import { AsyncLocalStorage } from "node:async_hooks";

/**
 * O servidor do Next põe o `AsyncLocalStorage` do Node no `globalThis` ao
 * subir (`next/dist/server/node-environment-baseline`). Os utilitários de
 * teste do Next importados direto não sobem servidor, mas trazem o console
 * remendado por ele: sem isto, o primeiro `console.log` (ou aviso do próprio
 * Next) do processo de teste derruba tudo com "AsyncLocalStorage accessed in
 * runtime where it is not available". Importe antes de qualquer `next/*`.
 */
const scope = globalThis as { AsyncLocalStorage?: unknown };
scope.AsyncLocalStorage ??= AsyncLocalStorage;
