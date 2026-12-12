import "../helpers/next-runtime";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { getRedirectUrl, unstable_getResponseFromNextConfig } from "next/experimental/testing/server";
import nextConfig from "../../next.config";

/**
 * O redirect do domínio antigo, pelo `next.config` de verdade: o utilitário do
 * próprio Next roda `headers`/`redirects`/`rewrites` como o servidor faz
 * (casamento do `source`, do `has` de host e montagem do destino com a query).
 */
const request = (url: string) => unstable_getResponseFromNextConfig({ url, nextConfig });

describe("domínio antigo → domínio de produção", () => {
  it("308 para o mesmo caminho e a mesma busca no domínio novo", async () => {
    const response = await request("https://dystopia-wheat.vercel.app/produtos?q=ryzen&pagina=2");
    assert.equal(response.status, 308);
    assert.equal(getRedirectUrl(response), "https://dystopia-fv.vercel.app/produtos?q=ryzen&pagina=2");
  });

  it("vale para a raiz, caminho fundo e a API de mídia", async () => {
    for (const [from, to] of [
      ["/", "/"],
      ["/produto/rtx-5090", "/produto/rtx-5090"],
      ["/pedido/DYS-2026-000123", "/pedido/DYS-2026-000123"],
      ["/api/midia/produtos/gpu.webp", "/api/midia/produtos/gpu.webp"],
    ]) {
      const response = await request(`https://dystopia-wheat.vercel.app${from}`);
      assert.equal(response.status, 308, from);
      assert.equal(getRedirectUrl(response), `https://dystopia-fv.vercel.app${to}`, from);
    }
  });

  it("o domínio novo e qualquer outro host seguem sem redirect", async () => {
    for (const url of [
      "https://dystopia-fv.vercel.app/produtos",
      "http://localhost:3000/produtos",
      "https://outro.dystopia-wheat.vercel.app/produtos",
    ]) {
      const response = await request(url);
      assert.equal(response.status, 200, url);
      assert.equal(getRedirectUrl(response), null, url);
    }
  });

  it("o cron fica de fora: o da Vercel não segue redirect", async () => {
    const response = await request("https://dystopia-wheat.vercel.app/api/cron/fila");
    assert.equal(response.status, 200);
    assert.equal(getRedirectUrl(response), null);
  });
});
