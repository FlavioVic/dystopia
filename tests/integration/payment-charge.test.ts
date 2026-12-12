/**
 * A cobrança no processo de pagamentos quando o mundo não colabora: duas
 * cópias do mesmo comando ao mesmo tempo (duplicata do relay, reenvio depois
 * da consulta de status, DLQ reprocessada, dois drenos), o Stripe ainda
 * processando, a consulta de status no meio da cobrança. A regra que todos
 * seguem: com o resultado da cobrança desconhecido, ninguém responde falha —
 * responder falha é a saga desfazer estoque e cupom de um cliente cobrado.
 *
 * O Stripe é falso (o `fetch`), o resto é o código de produção: consumidor,
 * serviço, banco de pagamentos, fila e saga.
 */

import assert from "node:assert/strict";
import { after, beforeEach, describe, it } from "node:test";
import { and, eq } from "drizzle-orm";
import { db } from "@/db";
import { orders, outbox, products } from "@/db/schema";
import type { QueueMessage } from "@/queue";
import { PAYMENT_REPLY_TIMEOUT_MS } from "@/saga/definitions/checkout";
import { getSagaWithSteps } from "@/saga/orchestrator";
import { reconcile } from "@/saga/reconcile";
import { runSagaInline } from "@/saga/runner";
import { PAYMENT_AUTHORIZE, PAYMENTS_QUEUE } from "@/services/payments/contract";
import { paymentsDb } from "@/services/payments/db";
import { payments } from "@/services/payments/schema";
import { AppError } from "@/shared/errors";
import { startCheckout } from "../helpers/checkout";
import { closeDatabase, resetDatabase, seedCheckoutFixture } from "../helpers/db";
import { lastErrorCode, pendingWork, settleSaga, waitForRetries, work } from "../helpers/saga";
import { fakeStripe, gate, handlersWithStripe, type StripeAnswer } from "../helpers/stripe";

beforeEach(resetDatabase);
after(closeDatabase);

const later = (ms: number) => new Date(Date.now() + ms);
const CARD = { paymentToken: "pm_card_visa", paymentMethod: "credit_card" } as const;

const succeeded = (id: string): StripeAnswer => ({ status: 200, body: { id, status: "succeeded" } });
const processing = (id: string): StripeAnswer => ({ status: 200, body: { id, status: "processing" } });
const keyInUse: StripeAnswer = {
  status: 409,
  body: { error: { type: "invalid_request_error", code: "idempotency_key_in_use" } },
};

async function stockOf(productId: string): Promise<number> {
  const product = await db.query.products.findFirst({ where: eq(products.id, productId) });
  return product?.stockQuantity ?? -1;
}

async function paymentStep(sagaId: string) {
  return (await getSagaWithSteps(sagaId))?.steps.find((row) => row.name === "authorize-payment");
}

async function orderStatus(orderId: string) {
  return (await db.query.orders.findFirst({ where: eq(orders.id, orderId) }))?.status;
}

async function authorizeCommands() {
  return db.query.outbox.findMany({
    where: and(eq(outbox.queue, PAYMENTS_QUEUE), eq(outbox.type, PAYMENT_AUTHORIZE)),
  });
}

/** O comando de cobrança que a saga gravou, como o consumidor o recebe. */
async function authorizeMessage(attempt = 1): Promise<QueueMessage> {
  const [command] = await authorizeCommands();
  assert.ok(command, "a saga gravou o comando de cobrança");
  return {
    id: command.id,
    queue: PAYMENTS_QUEUE,
    type: PAYMENT_AUTHORIZE,
    payload: command.payload as Record<string, unknown>,
    attempt,
    maxAttempts: command.maxAttempts,
  };
}

async function cardCheckout() {
  const fixture = await seedCheckoutFixture({ stock: 5, quantity: 1, priceCents: 25_000 });
  const checkout = await startCheckout(fixture, CARD);
  assert.equal((await runSagaInline(checkout.sagaId)).status, "waiting");
  return { fixture, checkout };
}

describe("cobrança — cópias concorrentes do comando", () => {
  it("a segunda cópia não chama o Stripe nem responde falha: o cliente cobrado fica com o pedido pago", async () => {
    const { fixture, checkout } = await cardCheckout();

    // 1ª cópia: o Stripe recebeu e está processando (a chamada fica em voo).
    // Qualquer outra chamada com a mesma chave enquanto isso: 409, como o
    // Stripe responde de verdade (`idempotency_key_in_use`).
    const inFlight = gate();
    const release = gate();
    const stripe = fakeStripe(async (_call, index) => {
      if (index > 0) return keyInUse;
      inFlight.open();
      await release.promise;
      return succeeded("pi_concorrente");
    });
    const handlers = handlersWithStripe(stripe.fetch);
    const message = await authorizeMessage();

    const first = handlers[PAYMENT_AUTHORIZE](message);
    await inFlight.promise;

    // 2ª cópia, na ÚLTIMA tentativa dela: se respondesse falha aqui, a saga
    // devolveria estoque e cancelaria o pedido de quem está sendo cobrado.
    let second: unknown;
    try {
      second = await handlers[PAYMENT_AUTHORIZE]({ ...message, attempt: message.maxAttempts }).then(
        () => null,
        (error: unknown) => error,
      );
    } finally {
      release.open();
      await first;
    }
    assert.ok(second instanceof AppError && second.retryable, "a cópia concorrente só tenta mais tarde");
    assert.equal(second.code, "payment_in_progress");

    const saga = await settleSaga(checkout.sagaId, { inline: false, handlers });
    assert.equal(saga.status, "completed");
    assert.equal(await orderStatus(checkout.orderId), "paid");
    assert.equal(await stockOf(fixture.product.id), 4);
    const rows = await paymentsDb.query.payments.findMany({ where: eq(payments.orderId, checkout.orderId) });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, "paid");
    assert.equal(rows[0].transactionId, "pi_concorrente");
    const charges = stripe.calls.filter((call) => call.method === "POST" && call.path === "payment_intents");
    assert.equal(charges.length, 1, "a cópia concorrente nem chegou ao Stripe");
  });

  it("consulta de status no meio da cobrança responde `pending`: a saga espera em vez de reenviar", async () => {
    const { checkout } = await cardCheckout();

    const inFlight = gate();
    const release = gate();
    const stripe = fakeStripe(async (_call, index) => {
      if (index > 0) return keyInUse;
      inFlight.open();
      await release.promise;
      return succeeded("pi_lento");
    });
    const handlers = handlersWithStripe(stripe.fetch);
    const first = handlers[PAYMENT_AUTHORIZE](await authorizeMessage());
    await inFlight.promise;

    try {
      // O prazo da resposta venceu com o Stripe ainda processando: a saga pergunta.
      assert.equal((await reconcile({ now: later(PAYMENT_REPLY_TIMEOUT_MS + 1_000) })).overdueRemoteSteps, 1);
      await work("payments", handlers); // responde a consulta (e a cópia original do comando volta para a espera)
      await work("saga", handlers); // aplica a resposta da consulta

      assert.equal((await authorizeCommands()).length, 1, "não reenviou a cobrança: ela está em andamento");
      assert.equal((await paymentStep(checkout.sagaId))?.status, "waiting");
    } finally {
      release.open();
      await first;
    }
    await waitForRetries();
    const saga = await settleSaga(checkout.sagaId, { inline: false, handlers });
    assert.equal(saga.status, "completed");
    assert.equal(await orderStatus(checkout.orderId), "paid");
  });
});

describe("cobrança — Stripe ainda processando", () => {
  it("PaymentIntent `processing` não é recusa: a saga não compensa e a cobrança fica pendente", async () => {
    const { fixture, checkout } = await cardCheckout();
    const stripe = fakeStripe(() => processing("pi_processando"));
    const handlers = handlersWithStripe(stripe.fetch);

    // As três tentativas do comando veem o Stripe processando.
    for (let round = 0; round < 3; round += 1) {
      await work("payments", handlers);
      await waitForRetries();
    }
    await work("saga", handlers);

    assert.equal((await paymentStep(checkout.sagaId))?.status, "waiting", "resultado desconhecido: espera");
    assert.equal(await orderStatus(checkout.orderId), "pending");
    assert.equal(await stockOf(fixture.product.id), 4, "estoque segue reservado");
    const [row] = await paymentsDb.query.payments.findMany({ where: eq(payments.orderId, checkout.orderId) });
    assert.equal(row?.status, "pending");
    assert.equal(row?.transactionId, "pi_processando", "guarda o PaymentIntent para consultar depois");
  });
});

/** O Stripe não respondeu a tempo: pode ter cobrado ou não. */
const timeout = () => new DOMException("The operation was aborted due to timeout", "TimeoutError");
/** Conexão recusada: a requisição nem saiu daqui — o Stripe não cobrou. */
const refused = () =>
  Object.assign(new TypeError("fetch failed"), {
    cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:443"), { code: "ECONNREFUSED" }),
  });

/** Leva o comando de cobrança pelas tentativas dele (com o backoff real das filas de espera). */
async function exhaustAuthorize(handlers: ReturnType<typeof handlersWithStripe>) {
  for (let round = 0; round < 3; round += 1) {
    await work("payments", handlers);
    await waitForRetries();
  }
  await work("saga", handlers);
}

describe("cobrança — resultado desconhecido nas tentativas esgotadas", () => {
  it("o Stripe não respondeu em nenhuma tentativa: a saga não compensa; a consulta reenvia e, de volta, conclui", async () => {
    const { fixture, checkout } = await cardCheckout();
    let stripeBack = false;
    const stripe = fakeStripe(() => (stripeBack ? succeeded("pi_voltou") : timeout()));
    const handlers = handlersWithStripe(stripe.fetch);

    await exhaustAuthorize(handlers);
    assert.equal((await paymentStep(checkout.sagaId))?.status, "waiting", "sem saber se cobrou, não desfaz");
    assert.equal(await orderStatus(checkout.orderId), "pending");
    assert.equal(await stockOf(fixture.product.id), 4);
    assert.equal((await pendingWork()).dead, 1, "o comando esgotado vai para a DLQ (alerta), sem resposta de falha");

    // Vencido o prazo, a saga pergunta: a cobrança foi interrompida sem
    // resultado — reenviar com a mesma chave é o que resolve.
    stripeBack = true;
    assert.equal((await reconcile({ now: later(PAYMENT_REPLY_TIMEOUT_MS + 1_000) })).overdueRemoteSteps, 1);
    await work("payments", handlers);
    await work("saga", handlers);
    assert.equal((await authorizeCommands()).length, 2, "reenviou a cobrança, com a mesma chave");

    const saga = await settleSaga(checkout.sagaId, { inline: false, handlers });
    assert.equal(saga.status, "completed");
    assert.equal(await orderStatus(checkout.orderId), "paid");
    const rows = await paymentsDb.query.payments.findMany({ where: eq(payments.orderId, checkout.orderId) });
    assert.deepEqual(
      rows.map((row) => [row.status, row.transactionId]),
      [["paid", "pi_voltou"]],
    );
    const keys = new Set(stripe.calls.map((call) => call.idempotencyKey));
    assert.equal(keys.size, 1, "todas as chamadas com a mesma chave de idempotência");
  });

  it("uma tentativa incerta basta: mesmo que a última nem tenha chegado ao Stripe, não responde falha", async () => {
    const { checkout } = await cardCheckout();
    const stripe = fakeStripe((_call, index) => (index === 0 ? timeout() : refused()));
    const handlers = handlersWithStripe(stripe.fetch);

    await exhaustAuthorize(handlers);
    assert.equal((await paymentStep(checkout.sagaId))?.status, "waiting");
    assert.equal(await orderStatus(checkout.orderId), "pending");
  });

  it("nenhuma tentativa chegou ao Stripe (conexão recusada): aí sim é falha, e a saga desfaz", async () => {
    const { fixture, checkout } = await cardCheckout();
    const stripe = fakeStripe(() => refused());
    const handlers = handlersWithStripe(stripe.fetch);

    await exhaustAuthorize(handlers);
    const saga = await settleSaga(checkout.sagaId, { inline: false, handlers });
    assert.equal(saga.status, "compensated");
    assert.equal(lastErrorCode(saga), "gateway_unavailable");
    assert.equal(await orderStatus(checkout.orderId), "cancelled");
    assert.equal(await stockOf(fixture.product.id), 5);
    const [row] = await paymentsDb.query.payments.findMany({ where: eq(payments.orderId, checkout.orderId) });
    assert.equal(row.status, "failed", "a recusa fica registrada");
  });

  it("PaymentIntent `processing`: a consulta de status pergunta ao Stripe pelo PaymentIntent e a saga conclui", async () => {
    const { checkout } = await cardCheckout();
    let settled = false;
    const stripe = fakeStripe((call) => {
      if (call.method === "POST") return processing("pi_lento");
      return settled ? succeeded("pi_lento") : processing("pi_lento");
    });
    const handlers = handlersWithStripe(stripe.fetch);

    await exhaustAuthorize(handlers);
    assert.equal((await paymentStep(checkout.sagaId))?.status, "waiting");
    const posts = stripe.calls.filter((call) => call.method === "POST");
    assert.equal(posts.length, 1, "as outras tentativas consultam o PaymentIntent em vez de criar de novo");
    assert.ok(stripe.calls.some((call) => call.method === "GET" && call.path === "payment_intents/pi_lento"));

    // O Stripe decide; vencido o prazo, a consulta de status pergunta a ele.
    settled = true;
    assert.equal((await reconcile({ now: later(PAYMENT_REPLY_TIMEOUT_MS + 1_000) })).overdueRemoteSteps, 1);
    const saga = await settleSaga(checkout.sagaId, { inline: false, handlers });
    assert.equal(saga.status, "completed");
    assert.equal(await orderStatus(checkout.orderId), "paid");
    assert.equal((await authorizeCommands()).length, 1, "não precisou reenviar a cobrança");
    const [row] = await paymentsDb.query.payments.findMany({ where: eq(payments.orderId, checkout.orderId) });
    assert.equal(row.status, "paid");
  });
});
