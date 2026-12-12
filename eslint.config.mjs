import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  {
    rules: {
      // Tirar um campo com `{ campo, ...resto }` não conta como variável sem
      // uso: é o jeito de mandar o objeto sem ele (ex.: o checkout tira o
      // `available` das linhas antes de montar o pedido).
      "@typescript-eslint/no-unused-vars": ["warn", { ignoreRestSiblings: true }],
    },
  },
  {
    // O zod passa por lib/zod.ts, que desliga o JIT dele (que testa eval e
    // vira violação de CSP no navegador).
    files: ["src/**/*.{ts,tsx}"],
    ignores: ["src/lib/zod.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          paths: [
            { name: "zod", message: 'Importe o z de "@/lib/zod" (sem JIT, sem eval barrado pela CSP).' },
            { name: "zod/v4", message: 'Importe o z de "@/lib/zod" (sem JIT, sem eval barrado pela CSP).' },
          ],
        },
      ],
    },
  },
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
    // Infraestrutura (Pulumi): pacote próprio, com tipos e testes próprios.
    "infra/**",
  ]),
]);

export default eslintConfig;
