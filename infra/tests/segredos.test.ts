import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as path from "node:path";
import { describe, it } from "node:test";

/** A trava do workflow AWS: o "subir" com "popular" apaga o banco que receber. */
const script = path.join(__dirname, "..", "app", "scripts", "conferir-segredos.sh");

const certos = {
  AWS_REGION: "us-east-2",
  NEON_OWNER_URL:
    "postgresql://neondb_owner:senha-certa@ep-teste-1.c-10.us-east-2.aws.neon.tech/neondb?sslmode=require&channel_binding=require",
  RABBITMQ_URL: "amqps://usuario:senha-fila@fila.rmq.cloudamqp.com/usuario",
  PULUMI_ACCESS_TOKEN: "pul-teste",
};

function conferir(trocas: Partial<typeof certos> = {}) {
  const env = { PATH: process.env.PATH ?? "", ...certos, ...trocas };
  const { status, stdout, stderr } = spawnSync("bash", [script], { env, encoding: "utf8" });
  return { status, saida: stdout + stderr };
}

describe("segredos do ambiente AWS", () => {
  it("aceita os valores certos", () => {
    assert.equal(conferir().status, 0);
  });

  it("recusa o banco da produção (outra região)", () => {
    const { status, saida } = conferir({
      NEON_OWNER_URL: "postgresql://neondb_owner:senha-certa@ep-loja-1.c-13.us-east-1.aws.neon.tech/neondb?sslmode=require",
    });
    assert.equal(status, 1);
    assert.match(saida, /PRODUÇÃO/);
  });

  it("não se engana com a região certa em outro pedaço da string", () => {
    const url = "postgresql://us-east-2:senha@ep-loja-1.us-east-1.aws.neon.tech/neondb?x=.us-east-2.aws.neon.tech";
    assert.equal(conferir({ NEON_OWNER_URL: url }).status, 1);
  });

  it("recusa valores trocados, senha escondida, pooler e vazio", () => {
    const neon = certos.NEON_OWNER_URL;
    for (const trocas of [
      { NEON_OWNER_URL: certos.RABBITMQ_URL },
      { RABBITMQ_URL: neon },
      { NEON_OWNER_URL: neon.replace("senha-certa", "****************") },
      { NEON_OWNER_URL: neon.replace("ep-teste-1.", "ep-teste-1-pooler.") },
      { NEON_OWNER_URL: "" },
      { RABBITMQ_URL: "" },
      { PULUMI_ACCESS_TOKEN: neon },
    ]) {
      assert.equal(conferir(trocas).status, 1, JSON.stringify(Object.keys(trocas)));
    }
  });

  it("aceita espaço ou linha em branco nas pontas, que vêm ao colar", () => {
    const { RABBITMQ_URL, NEON_OWNER_URL } = certos;
    for (const [antes, depois] of [["\n", ""], ["", "\n"], ["\r\n ", " \n\n"]]) {
      const colados = {
        RABBITMQ_URL: `${antes}${RABBITMQ_URL}${depois}`,
        NEON_OWNER_URL: `${antes}${NEON_OWNER_URL}${depois}`,
      };
      assert.equal(conferir(colados).status, 0, JSON.stringify([antes, depois]));
    }
  });

  it("diz qual é o defeito do endereço da fila", () => {
    for (const [valor, motivo] of [
      ["amqp://u:s@fila.rmq.cloudamqp.com/u", /com s/],
      [certos.NEON_OWNER_URL, /BANCO/],
      ["senha-fila", /pedaço/],
      ["amqps://u:****@fila.rmq.cloudamqp.com/u", /escondida/],
      ["amqps://u:s@fila.rmq.cloudamqp.com", /vhost/],
      ["amqps://fila.rmq.cloudamqp.com/u", /falta usuário/],
      [`${certos.RABBITMQ_URL} ${certos.RABBITMQ_URL}`, /mais de um texto/],
    ] as const) {
      const { status, saida } = conferir({ RABBITMQ_URL: valor });
      assert.equal(status, 1, String(motivo));
      assert.match(saida, motivo);
    }
  });

  it("nunca imprime o valor", () => {
    const { saida } = conferir({ RABBITMQ_URL: certos.NEON_OWNER_URL, NEON_OWNER_URL: certos.RABBITMQ_URL });
    assert.doesNotMatch(saida, /senha-certa|senha-fila/);
  });
});
