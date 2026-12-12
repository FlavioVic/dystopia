import "../helpers/next-runtime";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { NextRequest } from "next/server";
import { PATHNAME_HEADER, safeReturnPath, withReturnPath } from "@/lib/return-path";
import { proxy } from "@/proxy";

describe("destino de volta do login (?volta=)", () => {
  it("aceita caminho interno, com busca e âncora", () => {
    assert.equal(safeReturnPath("/checkout"), "/checkout");
    assert.equal(safeReturnPath("/pedido/DYS-2026-000123"), "/pedido/DYS-2026-000123");
    assert.equal(safeReturnPath("/produtos?q=ryzen&pagina=2"), "/produtos?q=ryzen&pagina=2");
    assert.equal(safeReturnPath("/servicos#orcamento"), "/servicos#orcamento");
    assert.equal(safeReturnPath("/"), "/");
    // Parâmetro repetido na URL chega como lista: vale o primeiro.
    assert.equal(safeReturnPath(["/favoritos", "//golpe.dev"]), "/favoritos");
  });

  it("normaliza o caminho antes de devolver", () => {
    assert.equal(safeReturnPath("/conta/../checkout"), "/checkout");
    assert.equal(safeReturnPath("/conta/./enderecos"), "/conta/enderecos");
    assert.equal(safeReturnPath("/%2e%2e/checkout"), "/checkout");
  });

  it("recusa outro domínio: esquema, // e /\\ (open redirect)", () => {
    for (const raw of [
      "https://golpe.dev",
      "http:golpe.dev",
      "javascript:alert(1)",
      "data:text/html,oi",
      "//golpe.dev",
      "//golpe.dev/checkout",
      "///golpe.dev",
      "/\\golpe.dev",
      "\\\\golpe.dev",
      "/..//golpe.dev",
      "/checkout/../..//golpe.dev",
      "golpe.dev",
      "checkout",
    ]) {
      assert.equal(safeReturnPath(raw), null, JSON.stringify(raw));
    }
  });

  it("recusa controle e barra invertida em qualquer lugar (o navegador os reescreve)", () => {
    for (const raw of ["/\t/golpe.dev", "/\n/golpe.dev", "/\r//golpe.dev", "/conta\\..\\..\\golpe.dev", "/a\u0000b"]) {
      assert.equal(safeReturnPath(raw), null, JSON.stringify(raw));
    }
  });

  it("recusa vazio, não-texto, longo demais e as próprias telas de acesso", () => {
    for (const raw of [undefined, null, "", 42, {}, [], `/${"a".repeat(600)}`]) {
      assert.equal(safeReturnPath(raw), null, JSON.stringify(raw));
    }
    for (const raw of ["/entrar", "/entrar/verificacao", "/cadastro?volta=/checkout", "/api/assistente"]) {
      assert.equal(safeReturnPath(raw), null, raw);
    }
    // Prefixo parecido não é a tela de acesso.
    assert.equal(safeReturnPath("/entrarx"), "/entrarx");
  });

  it("monta o link da tela de acesso só com destino válido", () => {
    assert.equal(withReturnPath("/entrar", "/checkout"), "/entrar?volta=%2Fcheckout");
    assert.equal(
      withReturnPath("/cadastro", "/produtos?q=a b&pagina=2"),
      "/cadastro?volta=%2Fprodutos%3Fq%3Da%2520b%26pagina%3D2",
    );
    assert.equal(withReturnPath("/entrar/verificacao", "//golpe.dev"), "/entrar/verificacao");
    assert.equal(withReturnPath("/entrar", null), "/entrar");
  });
});

describe("página pedida, do proxy ao login do painel", () => {
  /** `NextResponse.next({ request: { headers } })` leva os headers do request em `x-middleware-request-*`. */
  const forwarded = (url: string, headers?: Record<string, string>) =>
    proxy(new NextRequest(url, headers ? { headers } : {})).headers.get(`x-middleware-request-${PATHNAME_HEADER}`);

  it("o proxy repassa caminho e busca em x-pathname", () => {
    assert.equal(forwarded("https://loja.test/admin/pedidos?pagina=2&q=DYS"), "/admin/pedidos?pagina=2&q=DYS");
    assert.equal(forwarded("https://loja.test/admin"), "/admin");
  });

  it("o que o navegador mandou em x-pathname não passa: o proxy escreve por cima", () => {
    assert.equal(forwarded("https://loja.test/admin/cupons", { [PATHNAME_HEADER]: "//golpe.dev" }), "/admin/cupons");
  });

  it("o caminho vira `?volta=` só pelo mesmo juiz (header ausente ou forjado dá /entrar puro)", () => {
    assert.equal(
      withReturnPath("/entrar", forwarded("https://loja.test/admin/pedidos?pagina=2")),
      "/entrar?volta=%2Fadmin%2Fpedidos%3Fpagina%3D2",
    );
    for (const header of [null, "//golpe.dev", "https://golpe.dev/admin"]) {
      assert.equal(withReturnPath("/entrar", header), "/entrar", String(header));
    }
  });
});
