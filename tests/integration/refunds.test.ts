/**
 * Estorno depois do pivô, pelo painel: o dinheiro volta de verdade. Quem
 * estorna é pagamentos (processo e banco próprios), só por mensagem; a saga de
 * estorno leva o resto — estoque, cupom, status do pedido e o e-mail — e só
 * anda para frente. Pagamentos é o de produção, com o provedor simulado (Pix)
 * ou o Stripe falso (cartão).
 */

import assert from "node:assert/strict";
import { after, beforeEach, describe, it } from "node:test";
import { and, eq } from "drizzle-orm";
import { changeOrderStatus } from "@/application/admin-orders";
import { requestRefund } from "@/application/refunds";
import { ALL_OUTBOXES } from "@/composition/worker";
import { db } from "@/db";
import { coupons, notifications, orders, outbox, products, sagaSteps, sagas } from "@/db/schema";
import type { QueueMessage } from "@/queue";
import { purgeQueues } from "@/queue/broker";
import { relayAll } from "@/queue/relay";
import { readReplyTo, sendReply } from "@/queue/reply";
import { REFUND_REPLY_TIMEOUT_MS, REFUND_SAGA_TYPE } from "@/saga/definitions/refund";
import { SAGA_QUEUE } from "@/saga/messaging";
import { reconcile } from "@/saga/reconcile";
import { resumeHaltedSaga, runSagaInline } from "@/saga/runner";
import { listOrderEvents } from "@/services/orders";
import { PAYMENT_REFUND, PAYMENTS_QUEUE } from "@/services/payments/contract";
import { paymentsDb } from "@/services/payments/db";
import { payments } from "@/services/payments/schema";
import { startCheckout, type StartedCheckout } from "../helpers/checkout";
import { closeDatabase, resetDatabase, seedCheckoutFixture, type CheckoutFixture } from "../helpers/db";
import { IDLE, lastErrorCode, pendingWork, settleSaga, testHandlers, work } from "../helpers/saga";
import { fakeStripe, handlersWithStripe, type StripeAnswer } from "../helpers/stripe";

beforeEach(resetDatabase);
after(closeDatabase);

const later = (ms: number) => new Date(Date.now() + ms);

async function stockOf(productId: string): Promise<number> {
  return (await db.query.products.findFirst({ where: eq(products.id, productId) }))?.stockQuantity ?? -1;
}

async function couponUses(couponId: string): Promise<number> {
  return (await db.query.coupons.findFirst({ where: eq(coupons.id, couponId) }))?.usageCount ?? -1;
}

async function orderOf(orderId: string) {
  const order = await db.query.orders.findFirst({ where: eq(orders.id, orderId) });
  assert.ok(order);
  return order;
}

async function chargeOf(orderId: string) {
  const charges = await paymentsDb.query.payments.findMany({ where: eq(payments.orderId, orderId) });
  assert.equal(charges.length, 1, "uma cobrança por pedido");
  return charges[0];
}

async function sagaOf(sagaId: string) {
  return db.query.sagas.findFirst({ where: eq(sagas.id, sagaId) });
}

async function refundSagasOf(orderNumber: string) {
  return db.query.sagas.findMany({
    where: and(eq(sagas.correlationId, orderNumber), eq(sagas.type, REFUND_SAGA_TYPE)),
  });
}

async function refundCommands() {
  return db.query.outbox.findMany({ where: and(eq(outbox.queue, PAYMENTS_QUEUE), eq(outbox.type, PAYMENT_REFUND)) });
}

async function refundNotice(orderNumber: string) {
  return db.query.notifications.findFirst({ where: eq(notifications.dedupeKey, `order-refund:${orderNumber}`) });
}

async function eventsOf(orderId: string) {
  return (await listOrderEvents(db, orderId)).map((event) => [event.type, event.data]);
}

/** Estorno pedido e aceito: devolve o id da saga de estorno. */
async function refund(orderNumber: string): Promise<string> {
  const result = await requestRefund({ orderNumber });
  assert.ok(result.ok, result.ok ? "" : result.error);
  return result.sagaId;
}

async function paidOrder(options: { coupon?: boolean } = {}) {
  const fixture = await seedCheckoutFixture({
    stock: 5,
    quantity: 2,
    priceCents: 10_000,
    coupon: options.coupon ? { discountType: "fixed", discountValue: 1_000, maxUsage: 10 } : null,
  });
  const checkout = await startCheckout(fixture, { useCoupon: options.coupon });
  assert.equal((await settleSaga(checkout.sagaId)).status, "completed");
  assert.equal(await stockOf(fixture.product.id), 3);
  return { fixture, checkout };
}

/**
 * Checkout parado depois da cobrança: o passo `stopAt` gastou as tentativas
 * sem resultado (os executores morreram no meio), então a saga para em
 * `halted` com o cliente cobrado. Parar no `confirm-order` deixa o pedido
 * pendente; no `clear-cart`, já pago.
 */
async function haltedCheckout(stopAt: "confirm-order" | "clear-cart") {
  const fixture = await seedCheckoutFixture({
    stock: 5,
    quantity: 1,
    priceCents: 30_000,
    coupon: { discountType: "fixed", discountValue: 5_000, maxUsage: 10 },
  });
  const checkout = await startCheckout(fixture, { useCoupon: true });
  assert.equal((await runSagaInline(checkout.sagaId)).status, "waiting");
  await db.insert(sagaSteps).values({
    sagaId: checkout.sagaId,
    name: stopAt,
    position: stopAt === "confirm-order" ? 3 : 4,
    status: "pending",
    attempts: 8,
  });
  const halted = await settleSaga(checkout.sagaId, { inline: false });
  assert.equal(halted.status, "halted");
  assert.equal((await chargeOf(checkout.orderId)).status, "paid", "o cliente foi cobrado");
  assert.equal(await stockOf(fixture.product.id), 4);
  assert.equal(await couponUses(fixture.couponId!), 1);
  return { fixture, checkout };
}

describe("estorno de pedido pago", () => {
  it("devolve o dinheiro em pagamentos, o estoque e o cupom, reembolsa o pedido e avisa o cliente", async () => {
    const { fixture, checkout } = await paidOrder({ coupon: true });
    assert.equal(await couponUses(fixture.couponId!), 1);

    const sagaId = await refund(checkout.orderNumber);
    const saga = await settleSaga(sagaId, { inline: false });
    assert.equal(saga.status, "completed");
    assert.equal(saga.type, REFUND_SAGA_TYPE);

    assert.equal((await chargeOf(checkout.orderId)).status, "refunded", "o dinheiro voltou");
    assert.equal(await stockOf(fixture.product.id), 5, "pedido não despachado: as unidades voltam");
    assert.equal(await couponUses(fixture.couponId!), 0, "e o uso do cupom também");

    const order = await orderOf(checkout.orderId);
    assert.equal(order.status, "refunded");
    assert.equal(order.paymentStatus, "refunded", "o resumo do pagamento que o pedido guarda acompanha");
    assert.deepEqual(
      (await eventsOf(checkout.orderId)).map(([type]) => type),
      ["placed", "paid", "refunded"],
    );

    const notice = await refundNotice(checkout.orderNumber);
    assert.ok(notice, "e-mail de estorno gravado (sai pela outbox)");
    assert.match(notice.subject, /estornado/);
    assert.equal(notice.recipient, fixture.userEmail);
    assert.deepEqual(await pendingWork(), IDLE);
  });

  it("pedido despachado: estorna sem devolver estoque nem cupom — a mercadoria está com o cliente", async () => {
    const { fixture, checkout } = await paidOrder({ coupon: true });
    assert.deepEqual(await changeOrderStatus({ orderId: checkout.orderId, from: "paid", to: "shipped" }), { ok: true });

    const saga = await settleSaga(await refund(checkout.orderNumber), { inline: false });
    assert.equal(saga.status, "completed");
    assert.equal((await chargeOf(checkout.orderId)).status, "refunded");
    assert.equal(await stockOf(fixture.product.id), 3);
    assert.equal(await couponUses(fixture.couponId!), 1);
    assert.equal((await orderOf(checkout.orderId)).status, "refunded");
  });

  it("pedido cancelado à mão antes do estorno existir: devolve o dinheiro, o pedido fica cancelado", async () => {
    const { fixture, checkout } = await paidOrder();
    await db.update(orders).set({ status: "cancelled" }).where(eq(orders.id, checkout.orderId));

    assert.equal((await settleSaga(await refund(checkout.orderNumber), { inline: false })).status, "completed");
    assert.equal((await chargeOf(checkout.orderId)).status, "refunded");
    const order = await orderOf(checkout.orderId);
    assert.equal(order.status, "cancelled");
    assert.equal(order.paymentStatus, "refunded");
    assert.equal(await stockOf(fixture.product.id), 3, "quem cancelou à mão decidiu o estoque na época");
    assert.ok(await refundNotice(checkout.orderNumber));
  });

  it("cartão: o estorno vai ao Stripe com a cobrança certa e chave própria de idempotência", async () => {
    const stripe = fakeStripe((call): StripeAnswer => {
      if (call.path === "payment_intents") return { status: 200, body: { id: "pi_123", status: "succeeded" } };
      if (call.path === "refunds") return { status: 200, body: { id: "re_1", status: "succeeded" } };
      return new Error(`chamada inesperada: ${call.method} ${call.path}`);
    });
    const handlers = handlersWithStripe(stripe.fetch);
    const fixture = await seedCheckoutFixture({ stock: 5, quantity: 1 });
    const checkout = await startCheckout(fixture, { paymentToken: "pm_card_visa", paymentMethod: "credit_card" });
    assert.equal((await settleSaga(checkout.sagaId, { handlers })).status, "completed");

    const saga = await settleSaga(await refund(checkout.orderNumber), { inline: false, handlers });
    assert.equal(saga.status, "completed");
    const refunds = stripe.calls.filter((call) => call.path === "refunds");
    assert.equal(refunds.length, 1);
    assert.equal(refunds[0].params.get("payment_intent"), "pi_123");
    assert.equal(refunds[0].idempotencyKey, `order:${checkout.orderNumber}:payment:refund`);
    assert.equal((await chargeOf(checkout.orderId)).status, "refunded");
  });
});

describe("estornar e cancelar um checkout parado depois da cobrança", () => {
  it("parado antes de confirmar: estorna, devolve estoque e cupom, cancela o pedido e encerra a saga do checkout", async () => {
    const { fixture, checkout } = await haltedCheckout("confirm-order");
    assert.equal((await orderOf(checkout.orderId)).status, "pending");

    const sagaId = await refund(checkout.orderNumber);
    const closed = await sagaOf(checkout.sagaId);
    assert.equal(closed?.status, "compensated", "a saga do checkout sai de `halted` no mesmo commit");
    assert.equal(closed?.failureCode, "refunded");
    assert.deepEqual(await resumeHaltedSaga(checkout.sagaId), { resumed: false }, "Retomar não vale mais");

    assert.equal((await settleSaga(sagaId, { inline: false })).status, "completed");
    assert.equal((await chargeOf(checkout.orderId)).status, "refunded");
    assert.equal(await stockOf(fixture.product.id), 5);
    assert.equal(await couponUses(fixture.couponId!), 0);
    assert.equal((await orderOf(checkout.orderId)).status, "cancelled", "nunca foi confirmado: cancelado");
    assert.deepEqual(await eventsOf(checkout.orderId), [
      ["placed", {}],
      ["cancelled", { reason: "refunded" }],
    ]);
    assert.ok(await refundNotice(checkout.orderNumber));
  });

  it("parado depois de confirmar: o pedido pago vira reembolsado", async () => {
    const { fixture, checkout } = await haltedCheckout("clear-cart");
    assert.equal((await orderOf(checkout.orderId)).status, "paid");

    assert.equal((await settleSaga(await refund(checkout.orderNumber), { inline: false })).status, "completed");
    assert.equal((await chargeOf(checkout.orderId)).status, "refunded");
    assert.equal(await stockOf(fixture.product.id), 5);
    assert.equal((await orderOf(checkout.orderId)).status, "refunded");
  });

  it("Retomar e Estornar ao mesmo tempo: só um dos dois vale", async () => {
    const { checkout } = await haltedCheckout("confirm-order");

    const [resumed, refunded] = await Promise.all([
      resumeHaltedSaga(checkout.sagaId),
      requestRefund({ orderNumber: checkout.orderNumber }),
    ]);
    assert.notEqual(resumed.resumed, refunded.ok, "exatamente um ganhou");
    assert.equal((await refundSagasOf(checkout.orderNumber)).length, refunded.ok ? 1 : 0);
  });
});

describe("estorno — idempotência e falhas", () => {
  it("clique duplo ou dois admins ao mesmo tempo: um estorno só", async () => {
    const { fixture, checkout } = await paidOrder();

    const results = await Promise.all([1, 2, 3].map(() => requestRefund({ orderNumber: checkout.orderNumber })));
    assert.ok(results.every((result) => result.ok));
    const sagaIds = new Set(results.map((result) => (result.ok ? result.sagaId : "")));
    assert.equal(sagaIds.size, 1, "todos apontam a mesma saga");
    assert.equal(results.filter((result) => result.ok && !result.alreadyRequested).length, 1);
    assert.equal((await refundSagasOf(checkout.orderNumber)).length, 1);

    assert.equal((await settleSaga([...sagaIds][0], { inline: false })).status, "completed");
    const again = await requestRefund({ orderNumber: checkout.orderNumber });
    assert.ok(again.ok && again.alreadyRequested, "pedir de novo depois de pronto não estorna outra vez");
    assert.equal((await refundCommands()).length, 1, "um comando de estorno");
    assert.equal(await stockOf(fixture.product.id), 5, "o estoque voltou uma vez só");
  });

  it("o provedor recusa o estorno: a saga para em `halted` sem mexer na loja; retomada, termina", async () => {
    let refuse = true;
    const stripe = fakeStripe((call): StripeAnswer => {
      if (call.path === "payment_intents") return { status: 200, body: { id: "pi_9", status: "succeeded" } };
      if (refuse) {
        return { status: 400, body: { error: { type: "invalid_request_error", code: "charge_disputed" } } };
      }
      return { status: 200, body: { id: "re_9", status: "succeeded" } };
    });
    const handlers = handlersWithStripe(stripe.fetch);
    const fixture = await seedCheckoutFixture({ stock: 5, quantity: 1 });
    const checkout = await startCheckout(fixture, { paymentToken: "pm_card_visa", paymentMethod: "credit_card" });
    assert.equal((await settleSaga(checkout.sagaId, { handlers })).status, "completed");

    const sagaId = await refund(checkout.orderNumber);
    const halted = await settleSaga(sagaId, { inline: false, handlers });
    assert.equal(halted.status, "halted", "estorno que não anda alerta e espera alguém");
    assert.equal(lastErrorCode(halted), "payment_invalid");
    assert.equal((await chargeOf(checkout.orderId)).status, "paid");
    assert.equal((await orderOf(checkout.orderId)).status, "paid", "o pedido não muda sem o dinheiro voltar");
    assert.equal(await stockOf(fixture.product.id), 4, "nem o estoque");

    refuse = false;
    assert.deepEqual(await resumeHaltedSaga(sagaId), { resumed: true });
    assert.equal((await settleSaga(sagaId, { inline: false, handlers })).status, "completed");
    assert.equal((await chargeOf(checkout.orderId)).status, "refunded");
    assert.equal((await orderOf(checkout.orderId)).status, "refunded");
    assert.equal(await stockOf(fixture.product.id), 5);
  });

  it("pagamentos não tem cobrança aprovada para o pedido: para com `nothing_to_refund`, sem reembolsar no escuro", async () => {
    const { fixture, checkout } = await paidOrder();
    await paymentsDb.delete(payments).where(eq(payments.orderId, checkout.orderId));

    const halted = await settleSaga(await refund(checkout.orderNumber), { inline: false });
    assert.equal(halted.status, "halted");
    assert.equal(lastErrorCode(halted), "nothing_to_refund");
    assert.equal((await orderOf(checkout.orderId)).status, "paid");
    assert.equal(await stockOf(fixture.product.id), 3);
    assert.equal(
      await refundNotice(checkout.orderNumber),
      undefined,
      "e o cliente não é avisado de um estorno que não houve",
    );
  });

  it("pagamentos de antes do `requireCharge` responde `{ refunded: false }`: a loja não reembolsa no escuro", async () => {
    const { fixture, checkout } = await paidOrder();
    await paymentsDb.delete(payments).where(eq(payments.orderId, checkout.orderId));
    // O processo de pagamentos da versão anterior ignora o campo novo e responde "não estornei".
    const handlers = {
      ...testHandlers,
      [PAYMENT_REFUND]: async (message: QueueMessage) => {
        const replyTo = readReplyTo(message.payload);
        assert.ok(replyTo);
        await sendReply(paymentsDb, replyTo, { ok: true, output: { refunded: false }, attempts: message.attempt });
      },
    };

    const halted = await settleSaga(await refund(checkout.orderNumber), { inline: false, handlers });
    assert.equal(halted.status, "halted");
    assert.equal(lastErrorCode(halted), "nothing_to_refund");
    assert.equal((await orderOf(checkout.orderId)).status, "paid");
    assert.equal(await stockOf(fixture.product.id), 3);
  });

  it("resposta do estorno perdida: a consulta de status acha a cobrança estornada e a saga conclui sem estornar de novo", async () => {
    const { checkout } = await paidOrder();
    const sagaId = await refund(checkout.orderNumber);
    assert.equal((await runSagaInline(sagaId)).status, "waiting");
    await work("payments"); // estorna e grava a resposta (outbox de pagamentos)
    await relayAll(ALL_OUTBOXES);
    await purgeQueues([SAGA_QUEUE]); // a resposta sumiu no caminho
    assert.equal((await chargeOf(checkout.orderId)).status, "refunded");

    assert.equal((await reconcile({ now: later(REFUND_REPLY_TIMEOUT_MS + 1_000) })).overdueRemoteSteps, 1);
    const saga = await settleSaga(sagaId, { inline: false });
    assert.equal(saga.status, "completed");
    assert.equal((await refundCommands()).length, 1, "nada foi reenviado: o estorno já tinha acontecido");
    assert.equal((await orderOf(checkout.orderId)).status, "refunded");
  });

  it("não estorna o que não foi cobrado nem o que a saga do checkout ainda decide", async () => {
    const fixture = await seedCheckoutFixture({ stock: 5, quantity: 1 });
    const waiting = await startCheckout(fixture);
    assert.equal((await runSagaInline(waiting.sagaId)).status, "waiting");
    const inFlight = await requestRefund({ orderNumber: waiting.orderNumber });
    assert.equal(inFlight.ok, false);
    assert.match(inFlight.ok ? "" : inFlight.error, /andamento/);

    const declined: StartedCheckout = await startCheckout(await anotherFixture(), { simulate: "decline" });
    assert.equal((await settleSaga(declined.sagaId)).status, "compensated");
    const cancelled = await requestRefund({ orderNumber: declined.orderNumber });
    assert.equal(cancelled.ok, false);
    assert.match(cancelled.ok ? "" : cancelled.error, /desfeito/);

    assert.deepEqual(await requestRefund({ orderNumber: "DYS-0000-000000" }), {
      ok: false,
      error: "Pedido não encontrado.",
    });
    assert.equal((await refundCommands()).length, 0);
  });
});

async function anotherFixture(): Promise<CheckoutFixture> {
  return seedCheckoutFixture({ stock: 5, quantity: 1 });
}
