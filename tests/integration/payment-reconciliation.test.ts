/**
 * Conciliação entre pagamentos e pedidos. A loja não lê o banco de pagamentos:
 * pede o extrato por mensagem (`payments.ledger`, página a página), guarda a
 * foto do lado dela e compara com os pedidos e as sagas. Cada divergência
 * vira alerta crítico no painel. Pagamentos, fila e bancos são os de verdade.
 */

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, beforeEach, describe, it } from "node:test";
import { eq } from "drizzle-orm";
import { deleteAccount } from "@/application/account-privacy";
import { handleLedgerReply, LEDGER_REPLY, startPaymentReconciliation } from "@/application/payment-reconciliation";
import { requestRefund } from "@/application/refunds";
import { db } from "@/db";
import { erasedOrders, orders, outbox, paymentLedgerEntries, paymentReconciliations, sagas } from "@/db/schema";
import { computeAlerts, DEFAULT_THRESHOLDS } from "@/lib/observability";
import type { Discrepancy } from "@/lib/domain/payment-reconciliation";
import { purgeQueues } from "@/queue/broker";
import { ALL_QUEUES } from "@/composition/worker";
import { SAGA_QUEUE } from "@/saga/messaging";
import { paymentsDb } from "@/services/payments/db";
import { payments } from "@/services/payments/schema";
import { startCheckout } from "../helpers/checkout";
import { closeDatabase, resetDatabase, seedCheckoutFixture } from "../helpers/db";
import { settleSaga, work } from "../helpers/saga";

beforeEach(resetDatabase);
after(closeDatabase);

const later = (ms: number) => new Date(Date.now() + ms);
const past = (ms: number) => new Date(Date.now() - ms);
/** A foto do extrato tirada "daqui a pouco": tudo que o teste montou já aconteceu antes dela. */
const AFTER_THE_SETUP = () => later(2 * 60_000);

async function runOf(runId: string) {
  const run = await db.query.paymentReconciliations.findFirst({ where: eq(paymentReconciliations.id, runId) });
  assert.ok(run);
  return run;
}

/** Começa uma conciliação e consome as filas até ela terminar. */
async function reconcilePayments(options: Parameters<typeof startPaymentReconciliation>[0] = {}) {
  const started = await startPaymentReconciliation({ minIntervalMs: 0, now: AFTER_THE_SETUP(), ...options });
  assert.ok(started.started, "a conciliação começou");
  for (let round = 0; round < 100; round += 1) {
    const run = await runOf(started.runId);
    if (run.status !== "running") return run;
    if ((await work("all")).received === 0) await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("a conciliação não terminou");
}

function findingsOf(run: { findings: unknown }) {
  return (run.findings as Discrepancy[])
    .map((found) => [found.kind, found.reason, found.orderNumber])
    .sort((a, b) => String(a[1]).localeCompare(String(b[1])));
}

async function paidOrder() {
  const fixture = await seedCheckoutFixture({ stock: 5, quantity: 1 });
  const checkout = await startCheckout(fixture);
  assert.equal((await settleSaga(checkout.sagaId)).status, "completed");
  return { fixture, checkout };
}

describe("conciliação entre pagamentos e pedidos", () => {
  it("pedidos e cobranças em dia: nenhuma divergência, e a foto do extrato não fica guardada", async () => {
    await paidOrder();
    const declined = await startCheckout(await seedCheckoutFixture({ stock: 5, quantity: 1 }), { simulate: "decline" });
    assert.equal((await settleSaga(declined.sagaId)).status, "compensated");

    const run = await reconcilePayments();
    assert.equal(run.status, "finished");
    assert.deepEqual(run.findings, []);
    assert.equal(run.chargesChecked, 1, "só a cobrança aprovada entra no extrato (a recusada, não)");
    assert.ok(run.finishedAt);
    assert.equal((await db.select().from(paymentLedgerEntries)).length, 0);
  });

  it("cobrança aprovada sem pedido válido — cancelado à mão, checkout desfeito, pedido inexistente — vira alerta crítico", async () => {
    // O "cancelar" antigo do painel: trocava o status e o dinheiro ficava.
    const cancelled = await paidOrder();
    await db.update(orders).set({ status: "cancelled" }).where(eq(orders.id, cancelled.checkout.orderId));
    const undone = await paidOrder();
    await db.update(sagas).set({ status: "compensated" }).where(eq(sagas.id, undone.checkout.sagaId));
    await paymentsDb.insert(payments).values({
      orderId: randomUUID(),
      provider: "simulado",
      method: "pix",
      status: "paid",
      amountCents: 5_000,
      idempotencyKey: "order:DYS-2026-999999:payment",
    });

    const run = await reconcilePayments();
    assert.deepEqual(findingsOf(run), [
      ["charge_without_order", "checkout_compensated", undone.checkout.orderNumber],
      ["charge_without_order", "order_cancelled", cancelled.checkout.orderNumber],
      ["charge_without_order", "order_missing", null],
    ]);

    const alerts = computeAlerts(
      {
        dead: 0,
        broker: { status: "up" },
        outbox: { pending: 0, oldestPendingAgeMs: 0, failing: 0 },
        outboxesDown: [],
      },
      { stuck: 0, failed: 0, halted: 0, overdueRemote: 0 },
      DEFAULT_THRESHOLDS,
      { reconciliation: { discrepancies: run.findings as Discrepancy[] } },
    );
    assert.deepEqual(
      alerts.map((alert) => [alert.id, alert.level]),
      [["charge-without-order", "critical"]],
    );
    assert.match(alerts[0].title, /^3 cobranças/);
  });

  it("pedido pago sem cobrança aprovada: estornada por fora ou inexistente", async () => {
    const refundedOutside = await paidOrder();
    await paymentsDb
      .update(payments)
      .set({ status: "refunded" })
      .where(eq(payments.orderId, refundedOutside.checkout.orderId));
    const missing = await paidOrder();
    await paymentsDb.delete(payments).where(eq(payments.orderId, missing.checkout.orderId));

    const run = await reconcilePayments();
    assert.deepEqual(
      findingsOf(run).map(([kind, reason]) => [kind, reason]),
      [
        ["order_without_charge", "charge_not_approved"],
        ["order_without_charge", "charge_not_approved"],
      ],
    );
    assert.deepEqual(
      new Set(findingsOf(run).map(([, , orderNumber]) => orderNumber)),
      new Set([refundedOutside.checkout.orderNumber, missing.checkout.orderNumber]),
    );
  });

  it("cobrança sem resultado parada há tempo demais é divergência; a recente ainda está andando", async () => {
    const charge = (createdAt: Date) => ({
      orderId: randomUUID(),
      provider: "stripe",
      method: "credit_card" as const,
      status: "pending" as const,
      amountCents: 9_000,
      idempotencyKey: `order:${randomUUID()}:payment`,
      outcomeUnknown: true,
      createdAt,
    });
    const [stuck] = await paymentsDb
      .insert(payments)
      .values([charge(past(2 * 60 * 60_000)), charge(new Date())])
      .returning({ id: payments.id });

    const run = await reconcilePayments();
    assert.deepEqual(
      (run.findings as Discrepancy[]).map((found) => [found.kind, found.reason, found.paymentId]),
      [["charge_stuck", "outcome_unknown", stuck.id]],
    );
  });

  it("estorno em andamento e pedido apagado com a conta (LGPD) não são divergência", async () => {
    const refunding = await paidOrder();
    assert.ok((await requestRefund({ orderNumber: refunding.checkout.orderNumber })).ok);
    await db.delete(outbox); // a saga de estorno fica no meio do caminho…
    await paymentsDb
      .update(payments)
      .set({ status: "refunded" })
      .where(eq(payments.orderId, refunding.checkout.orderId)); // …com o dinheiro já devolvido

    const erased = await paidOrder();
    assert.deepEqual(await deleteAccount(erased.fixture.userId), { deleted: true });
    assert.ok(
      await db.query.erasedOrders.findFirst({ where: eq(erasedOrders.orderId, erased.checkout.orderId) }),
      "a exclusão guarda só o id do pedido apagado",
    );

    const run = await reconcilePayments();
    assert.deepEqual(run.findings, []);
    assert.equal(run.chargesChecked, 1, "a cobrança do pedido apagado continua no extrato");
  });

  it("o que mudou depois da foto do extrato fica para a próxima conciliação", async () => {
    const { checkout } = await paidOrder();
    await db.update(orders).set({ status: "cancelled", updatedAt: new Date() }).where(eq(orders.id, checkout.orderId));

    assert.deepEqual((await reconcilePayments({ now: new Date() })).findings, []);
    assert.deepEqual(findingsOf(await reconcilePayments()), [
      ["charge_without_order", "order_cancelled", checkout.orderNumber],
    ]);
  });
});

describe("conciliação — a conversa com pagamentos", () => {
  it("várias páginas: a conversa segue até a última, e resposta repetida não conta duas vezes", async () => {
    for (let i = 0; i < 3; i += 1) await paidOrder();
    const started = await startPaymentReconciliation({ minIntervalMs: 0, now: AFTER_THE_SETUP(), pageSize: 1 });
    assert.ok(started.started);

    await work("payments"); // pagamentos responde a primeira página (na outbox dele)
    const [reply] = await paymentsDb.query.outbox.findMany({ where: eq(outbox.type, LEDGER_REPLY) });
    assert.ok(reply, "a resposta volta pela outbox de pagamentos");
    const message = {
      id: reply.id,
      queue: SAGA_QUEUE,
      type: LEDGER_REPLY,
      payload: reply.payload as Record<string, unknown>,
      attempt: 1,
      maxAttempts: reply.maxAttempts,
    };
    await handleLedgerReply(message);
    await handleLedgerReply(message); // entrega repetida
    assert.equal((await runOf(started.runId)).pages, 1);
    assert.equal((await db.select().from(paymentLedgerEntries)).length, 1);

    let run = await runOf(started.runId);
    for (let round = 0; round < 100 && run.status === "running"; round += 1) {
      if ((await work("all")).received === 0) await new Promise((resolve) => setTimeout(resolve, 50));
      run = await runOf(started.runId);
    }
    assert.equal(run.status, "finished");
    assert.equal(run.pages, 3, "uma página por cobrança, sem página vazia no fim");
    assert.equal(run.chargesChecked, 3);
    assert.deepEqual(run.findings, []);
  });

  it("uma conciliação de cada vez e não antes do intervalo; a que ficou sem resposta é abandonada", async () => {
    const first = await startPaymentReconciliation({ minIntervalMs: 0 });
    assert.ok(first.started);
    assert.deepEqual(await startPaymentReconciliation({ minIntervalMs: 0 }), { started: false, reason: "running" });

    // A resposta se perdeu (pagamentos fora, fila apagada): a conciliação velha é abandonada e outra começa.
    await db.delete(outbox);
    await purgeQueues(ALL_QUEUES);
    const second = await startPaymentReconciliation({ minIntervalMs: 0, now: later(20 * 60_000) });
    assert.ok(second.started);
    assert.equal((await runOf(first.runId)).status, "abandoned");

    const done = await reconcilePayments({ minIntervalMs: 0, now: later(25 * 60_000) }).catch(() => null);
    assert.equal(done, null, "com a segunda rodando, não começa a terceira");
    for (let round = 0; round < 100 && (await runOf(second.runId)).status === "running"; round += 1) {
      if ((await work("all")).received === 0) await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal((await runOf(second.runId)).status, "finished");
    assert.deepEqual(await startPaymentReconciliation({ now: later(21 * 60_000) }), {
      started: false,
      reason: "recent",
    });
  });
});
