import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildCsp } from "@/lib/csp";
import { z } from "@/lib/zod";
import { config } from "@/proxy";

function directive(csp: string, name: string): string[] {
  const found = csp.split("; ").find((part) => part.startsWith(`${name} `));
  return found ? found.split(" ").slice(1) : [];
}

describe("CSP", () => {
  it("script só com o nonce do request, sem inline nem eval em produção", () => {
    const scripts = directive(buildCsp("abc123"), "script-src");
    assert.ok(scripts.includes("'nonce-abc123'"));
    assert.ok(scripts.includes("'strict-dynamic'"));
    assert.ok(!scripts.includes("'unsafe-inline'"));
    assert.ok(!scripts.includes("'unsafe-eval'"));
  });

  it("dev libera eval (stack de erro do React) e websocket do HMR", () => {
    const csp = buildCsp("n", { dev: true });
    assert.ok(directive(csp, "script-src").includes("'unsafe-eval'"));
    assert.ok(directive(csp, "connect-src").includes("ws:"));
    assert.ok(!csp.includes("upgrade-insecure-requests"));
  });

  it("bloqueia iframe da loja, plugin e troca de base", () => {
    const csp = buildCsp("n");
    assert.deepEqual(directive(csp, "frame-ancestors"), ["'none'"]);
    assert.deepEqual(directive(csp, "object-src"), ["'none'"]);
    assert.deepEqual(directive(csp, "base-uri"), ["'self'"]);
  });

  it("libera só o necessário para o Stripe Elements", () => {
    const csp = buildCsp("n");
    assert.deepEqual(directive(csp, "frame-src"), ["https://js.stripe.com", "https://hooks.stripe.com"]);
    // Origem inteira na lista (um Set, não busca de texto dentro da URL).
    assert.ok(new Set(directive(csp, "connect-src")).has("https://api.stripe.com"));
  });

  it("o proxy (que põe a CSP com nonce) pega toda página, inclusive /portfolio, e pula os arquivos de public/", () => {
    // O `source` é um path-to-regexp com um grupo em regex pura: vale como RegExp.
    const [rule] = config.matcher;
    const matches = new RegExp(`^${rule.source}$`);
    for (const page of ["/", "/portfolio", "/produtos", "/produto/rtx-5090", "/sobre", "/admin"]) {
      assert.ok(matches.test(page), `${page} tem que passar pelo proxy`);
    }
    for (const asset of ["/portfolio/tracer.webp", "/images/products/gpu.webp", "/api/assistente", "/favicon.ico"]) {
      assert.ok(!matches.test(asset), `${asset} não renderiza HTML`);
    }
  });

  it("o zod da aplicação valida sem new Function (eval que a CSP barra no navegador)", () => {
    const original = globalThis.Function;
    let evals = 0;
    globalThis.Function = new Proxy(original, {
      construct(target, args, newTarget) {
        evals += 1;
        return Reflect.construct(target, args, newTarget);
      },
    });
    const parse = () => {
      const schema = z.object({ nome: z.string().min(1), quantidade: z.number().int() });
      assert.deepEqual(schema.parse({ nome: "RTX", quantidade: 2 }), { nome: "RTX", quantidade: 2 });
      assert.equal(schema.safeParse({ nome: "", quantidade: 1.5 }).success, false);
    };
    try {
      parse();
      assert.equal(evals, 0, "lib/zod.ts liga o jitless");

      // Controle: com o JIT ligado o mesmo parse usa new Function, então o
      // espião enxerga o que a CSP barraria.
      z.config({ jitless: false });
      parse();
      assert.ok(evals > 0, "o espião pega o new Function do JIT");
    } finally {
      z.config({ jitless: true });
      globalThis.Function = original;
    }
  });
});
