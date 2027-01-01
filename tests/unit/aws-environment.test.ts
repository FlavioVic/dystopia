import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import { getLiveAwsAddress, parseAwsAddress } from "@/lib/aws-environment";

describe("endereço do ambiente AWS", () => {
  it("aceita o endereço da CloudFront, com a quebra de linha do arquivo", () => {
    assert.equal(parseAwsAddress("https://d111111abcdef8.cloudfront.net\n"), "https://d111111abcdef8.cloudfront.net");
  });

  it("recusa qualquer outro lugar (o servidor busca nesse endereço)", () => {
    for (const text of [
      "",
      "http://d111111abcdef8.cloudfront.net",
      "https://d111111abcdef8.cloudfront.net.exemplo.com",
      "https://exemplo.com/d111111abcdef8.cloudfront.net",
      "https://usuario@d111111abcdef8.cloudfront.net",
      "http://169.254.169.254/latest/meta-data",
    ]) {
      assert.equal(parseAwsAddress(text), null, text);
    }
  });

  it("derrubado, responde desligado: a conferência não pode vir do cache", async () => {
    const address = "https://d111111abcdef8.cloudfront.net";
    let up = true;
    const fetchMock = mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
      if (url !== `${address}/api/health`) return new Response(`${address}\n`);
      assert.equal(init.cache, "no-store");
      if (!up) throw new TypeError("fetch failed");
      return new Response("ok");
    });
    try {
      assert.equal(await getLiveAwsAddress(), address);
      up = false;
      assert.equal(await getLiveAwsAddress(), null);
    } finally {
      fetchMock.mock.restore();
    }
  });
});
