/**
 * Stripe falso para os testes de integração do processo de pagamentos: o
 * mesmo código de produção (consumidor, serviço, gateway, cliente REST), só
 * que o `fetch` responde o que o teste mandar — inclusive segurando uma
 * chamada "em voo" até o teste soltar, que é como se reproduz duas cópias do
 * comando cobrando ao mesmo tempo.
 */

import type { Handlers } from "@/queue/worker";
import { createPaymentHandlers } from "@/services/payments/consumer";
import type { FetchLike } from "@/services/payments/stripe";
import { testHandlers } from "./saga";

export type StripeCall = { method: string; path: string; params: URLSearchParams; idempotencyKey?: string };
export type StripeAnswer = { status: number; body: unknown } | Error;

/** Responde cada chamada com o que o roteiro devolver (pode esperar: chamada em voo). */
export function fakeStripe(script: (call: StripeCall, index: number) => StripeAnswer | Promise<StripeAnswer>) {
  const calls: StripeCall[] = [];
  const fetch: FetchLike = async (url, init) => {
    const headers = (init.headers ?? {}) as Record<string, string>;
    const call: StripeCall = {
      method: init.method ?? "GET",
      path: new URL(url).pathname.replace(/^\/v1\//, ""),
      params: new URLSearchParams(typeof init.body === "string" ? init.body : ""),
      idempotencyKey: headers["Idempotency-Key"],
    };
    calls.push(call);
    const answer = await script(call, calls.length - 1);
    if (answer instanceof Error) throw answer;
    return new Response(JSON.stringify(answer.body), { status: answer.status });
  };
  return { fetch, calls };
}

/** Os handlers do teste, com pagamentos falando com o Stripe falso. */
export function handlersWithStripe(fetch: FetchLike): Handlers {
  return {
    ...testHandlers,
    ...createPaymentHandlers({ stripe: { secretKey: "sk_test_falso" }, fetch, allowTestTokens: true }),
  };
}

/** Promessa que o teste resolve quando quiser (segura a chamada em voo). */
export function gate<T = void>() {
  let open!: (value: T) => void;
  const promise = new Promise<T>((resolve) => (open = resolve));
  return { promise, open };
}
