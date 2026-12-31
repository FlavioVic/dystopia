import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";

const scripts = path.join(__dirname, "..", "app", "scripts");

function run(script: string, args: string[], env: Record<string, string>): Promise<{ status: number | null; saida: string }> {
  return new Promise((resolve) => {
    const child = spawn("bash", [path.join(scripts, script), ...args], { env: { PATH: process.env.PATH ?? "", ...env } });
    let saida = "";
    child.stdout.on("data", (chunk) => (saida += chunk));
    child.stderr.on("data", (chunk) => (saida += chunk));
    child.on("close", (status) => resolve({ status, saida }));
  });
}

/** Uma loja de mentira: diz a versão que mandarem e devolve o catálogo que mandarem. */
const servers: Server[] = [];
async function loja(versao: () => string, catalogo: string): Promise<string> {
  const server = createServer((request, response) => {
    if (request.url === "/api/health") response.end(JSON.stringify({ status: "ok", version: versao() }));
    else response.end(catalogo);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
after(() => servers.forEach((server) => server.close()));

describe("conferir o que está no ar", () => {
  const nova = "a".repeat(40);
  const rapido = { TENTATIVAS: "3", ESPERA: "0", NO_PROXY: "127.0.0.1", no_proxy: "127.0.0.1" };

  it("passa quando a versão nova responde, mesmo que demore", async () => {
    let chamadas = 0;
    const url = await loja(() => (++chamadas < 3 ? "velha" : nova), '<a href="/produto/x">');
    assert.equal((await run("conferir-no-ar.sh", [url, nova], rapido)).status, 0);
  });

  it("falha quando o ECS voltou para a versão anterior", async () => {
    const url = await loja(() => "b".repeat(40), '<a href="/produto/x">');
    const { status, saida } = await run("conferir-no-ar.sh", [url, nova], rapido);
    assert.equal(status, 1);
    assert.match(saida, /Versão errada/);
  });

  it("falha com o catálogo vazio", async () => {
    const url = await loja(() => nova, "nenhum item");
    const { status, saida } = await run("conferir-no-ar.sh", [url, nova], rapido);
    assert.equal(status, 1);
    assert.match(saida, /popular/);
  });
});

describe("derrubar", () => {
  /** `pulumi` e `aws` de mentira: o destroy falha as primeiras `falhas` vezes. */
  function ambiente(falhas: number) {
    const pasta = mkdtempSync(path.join(tmpdir(), "derrubar-"));
    const registro = path.join(pasta, "chamadas");
    const programas = {
      pulumi: `echo "pulumi $*" >> "${registro}"; [ "$(grep -c '^pulumi destroy' "${registro}")" -gt ${falhas} ]`,
      aws: `echo "aws $*" >> "${registro}"; case "$*" in *describe*) echo "sg-1 sg-2";; esac`,
    };
    for (const [nome, corpo] of Object.entries(programas)) {
      writeFileSync(path.join(pasta, nome), `#!/usr/bin/env bash\n${corpo}\n`);
      chmodSync(path.join(pasta, nome), 0o755);
    }
    const env = { PATH: `${pasta}:${process.env.PATH}`, ESPERA: "0" };
    return { env, chamadas: () => (existsSync(registro) ? readFileSync(registro, "utf8") : "") };
  }

  it("de primeira: não mexe em mais nada", async () => {
    const { env, chamadas } = ambiente(0);
    assert.equal((await run("derrubar.sh", [], env)).status, 0);
    assert.doesNotMatch(chamadas(), /^aws/m);
  });

  it("solta a trava que um job cortado deixou, antes de derrubar", async () => {
    const { env, chamadas } = ambiente(0);
    await run("derrubar.sh", [], env);
    assert.match(chamadas(), /^pulumi cancel --yes\npulumi destroy --yes/);
  });

  it("travou na rede: apaga o que o CloudFront deixou e tenta de novo", async () => {
    const { env, chamadas } = ambiente(1);
    assert.equal((await run("derrubar.sh", [], env)).status, 0);
    assert.match(chamadas(), /delete-security-group --group-id sg-1/);
    assert.match(chamadas(), /delete-security-group --group-id sg-2/);
  });

  it("não deu nem na segunda: o job fica vermelho", async () => {
    const { env } = ambiente(5);
    assert.notEqual((await run("derrubar.sh", [], env)).status, 0);
  });
});
