/**
 * Compensação da saga sob falha de infraestrutura: o banco recusa a baixa ou
 * a devolução de estoque no meio do passo (trigger de `helpers/faults.ts`), e
 * a saga tem de se recuperar sozinha — sem desistir antes da hora e sem
 * perder o motivo do cancelamento.
 */

import assert from "node:assert/strict";
import { after, afterEach, beforeEach, describe, it } from "node:test";
import { and, eq, sql } from "drizzle-orm";
import { db } from "@/db";
import { orders, products, sagas, sagaSteps } from "@/db/schema";
import { retryFailedCompensation, runSagaInline } from "@/saga/runner";
import { listOrderEvents } from "@/services/orders";
import { paymentsDb } from "@/services/payments/db";
import { payments } from "@/services/payments/schema";
import { closeDatabase, resetDatabase, seedCheckoutFixture } from "../helpers/db";
import { startCheckout } from "../helpers/checkout";
import { clearStockFaults, failStockWrites } from "../helpers/faults";
import { lastErrorCode, settleSaga, work } from "../helpers/saga";

beforeEach(resetDatabase);
afterEach(clearStockFaults);
after(closeDatabase);

async function stockOf(productId: string): Promise<number> {
  const product = await db.query.products.findFirst({
    where: eq(products.id, productId),
    columns: { stockQuantity: true },
  });
  return product?.stockQuantity ?? -1;
}

async function stepRow(sagaId: string, name: string) {
  return db.query.sagaSteps.findFirst({ where: and(eq(sagaSteps.sagaId, sagaId), eq(sagaSteps.name, name)) });
}

async function orderStatus(orderId: string) {
  return (await db.query.orders.findFirst({ where: eq(orders.id, orderId), columns: { status: true } }))?.status;
}

describe("compensação — tentativas próprias", () => {
  it("passo que precisou de retry para ser aplicado ainda pode ser desfeito com retry", async () => {
    const fixture = await seedCheckoutFixture({ stock: 5, quantity: 1 });
    // A baixa falha uma vez (o passo é aplicado na 2ª tentativa); a cobrança
    // é recusada; a devolução falha uma vez também.
    await failStockWrites({ reserve: 1, release: 1 });
    const checkout = await startCheckout(fixture, { simulate: "decline" });

    const saga = await settleSaga(checkout.sagaId, { timeoutMs: 30_000 });
    assert.equal(saga.status, "compensated", "uma falha transitória ao devolver não deixa a saga `failed`");
    assert.equal(await stockOf(fixture.product.id), 5, "estoque devolvido");
    assert.equal(await orderStatus(checkout.orderId), "cancelled");

    const reserve = await stepRow(checkout.sagaId, "reserve-stock");
    assert.equal(reserve?.status, "compensated");
    assert.equal(reserve?.attempts, 2, "o log guarda as tentativas de aplicar…");
    assert.equal(reserve?.compensationAttempts, 2, "…e, à parte, as de desfazer");
  });
});

/** Espera até alguma sessão do banco ficar parada esperando lock de linha. */
async function untilSomeoneWaitsForALock() {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const result = await db.execute(
      sql`select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`,
    );
    if (Number((result.rows[0] as { n: number }).n) > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("ninguém ficou esperando o lock");
}

/** Checkout recusado com a resposta da recusa já na fila da saga (ninguém compensou ainda). */
async function declinedCheckout() {
  const fixture = await seedCheckoutFixture({ stock: 5, quantity: 1 });
  const checkout = await startCheckout(fixture, { simulate: "decline" });
  await runSagaInline(checkout.sagaId); // baixa o estoque e manda a cobrança
  await work("payments"); // recusada: a resposta sai pela outbox de pagamentos
  assert.equal(await stockOf(fixture.product.id), 4);
  return { fixture, checkout };
}

describe("tentativas contadas antes de executar", () => {
  it("passo que já gastou as tentativas sem resultado não executa de novo: a saga desfaz", async () => {
    const fixture = await seedCheckoutFixture({ stock: 5, quantity: 1 });
    const checkout = await startCheckout(fixture);
    // O que três executores que morreram no meio da baixa deixam: a tentativa
    // é registrada ANTES de executar (invariante 4) e nada mais commitou.
    await db
      .insert(sagaSteps)
      .values({ sagaId: checkout.sagaId, name: "reserve-stock", position: 0, status: "pending", attempts: 3 });

    const saga = await settleSaga(checkout.sagaId);
    assert.equal(saga.status, "compensated", "a 4ª tentativa não roda: o passo desiste e a saga desfaz");
    assert.equal(lastErrorCode(saga), "attempts_exhausted");
    assert.equal(await stockOf(fixture.product.id), 5, "nenhuma baixa");
    assert.equal(await orderStatus(checkout.orderId), "cancelled");
    const reserve = await stepRow(checkout.sagaId, "reserve-stock");
    assert.equal(reserve?.status, "failed");
    assert.equal(reserve?.attempts, 3);
    assert.equal((await paymentsDb.select().from(payments)).length, 0, "e nada foi cobrado");
  });

  it("a tentativa de desfazer é contada antes de executar: o executor que trava no meio já gastou a dele", async () => {
    const { fixture, checkout } = await declinedCheckout();

    // Segura a linha do produto: a devolução do estoque fica parada no lock —
    // é onde um executor que morre no meio da compensação estaria.
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let locked!: () => void;
    const isLocked = new Promise<void>((resolve) => (locked = resolve));
    const holder = db.transaction(async (tx) => {
      await tx.execute(sql`select 1 from products where id = ${fixture.product.id} for update`);
      locked();
      await held;
    });
    await isLocked;

    const running = settleSaga(checkout.sagaId, { inline: false });
    try {
      await untilSomeoneWaitsForALock();
      const reserve = await stepRow(checkout.sagaId, "reserve-stock");
      assert.equal(reserve?.compensationAttempts, 1, "registrada antes de devolver o estoque");
    } finally {
      release();
      await holder;
    }

    const saga = await running;
    assert.equal(saga.status, "compensated");
    assert.equal(await stockOf(fixture.product.id), 5);
    assert.equal(
      (await stepRow(checkout.sagaId, "reserve-stock"))?.compensationAttempts,
      1,
      "uma tentativa, uma conta",
    );
  });

  it("compensação que já gastou as tentativas sem resultado não executa de novo: a saga para em `failed`", async () => {
    const { fixture, checkout } = await declinedCheckout();
    // Três executores morreram devolvendo o estoque (cada um contou a sua).
    await db
      .update(sagaSteps)
      .set({ compensationAttempts: 3 })
      .where(and(eq(sagaSteps.sagaId, checkout.sagaId), eq(sagaSteps.name, "reserve-stock")));

    const saga = await settleSaga(checkout.sagaId);
    assert.equal(saga.status, "failed", "para e alerta em vez de girar para sempre");
    assert.match(saga.lastError ?? "", /reserve-stock/);
    assert.equal(await stockOf(fixture.product.id), 4, "a 4ª devolução não rodou");
  });
});

describe("compensação — motivo do cancelamento", () => {
  async function cancellationEvents(orderId: string) {
    return (await listOrderEvents(db, orderId)).map((event) => [event.type, event.data]);
  }

  it("retry da compensação não troca o motivo: o pedido cancela com o código da recusa, não com o erro técnico", async () => {
    const fixture = await seedCheckoutFixture({ stock: 5, quantity: 1 });
    await failStockWrites({ release: 1 });
    const checkout = await startCheckout(fixture, { simulate: "decline" });

    const saga = await settleSaga(checkout.sagaId, { timeoutMs: 30_000 });
    assert.equal(saga.status, "compensated");
    assert.equal(saga.failureCode, "payment_declined");
    assert.equal(lastErrorCode(saga), "payment_declined");
    assert.deepEqual(await cancellationEvents(checkout.orderId), [
      ["placed", {}],
      ["cancelled", { reason: "payment_declined" }],
    ]);
  });

  it("retry de um passo antes da falha também não troca o motivo da saga", async () => {
    const fixture = await seedCheckoutFixture({ stock: 5, quantity: 1 });
    await failStockWrites({ reserve: 1 });
    const checkout = await startCheckout(fixture, { simulate: "decline" });

    const saga = await settleSaga(checkout.sagaId, { timeoutMs: 30_000 });
    assert.equal(saga.status, "compensated");
    assert.equal(lastErrorCode(saga), "payment_declined", "não o erro do retry que já passou");
    assert.deepEqual(await cancellationEvents(checkout.orderId), [
      ["placed", {}],
      ["cancelled", { reason: "payment_declined" }],
    ]);
  });
});

describe("compensação que falhou de vez — Desfazer de novo", () => {
  it("depois de corrigida a causa, a saga volta a desfazer do zero e termina desfeita, com o motivo de antes", async () => {
    const { fixture, checkout } = await declinedCheckout();
    // A devolução do estoque falha nas três tentativas: a saga para em `failed`.
    await failStockWrites({ release: 3 });
    const failed = await settleSaga(checkout.sagaId, { timeoutMs: 30_000 });
    assert.equal(failed.status, "failed");
    assert.equal(await stockOf(fixture.product.id), 4, "o estoque não voltou");
    assert.equal(await orderStatus(checkout.orderId), "pending");

    await clearStockFaults(); // alguém corrigiu a causa
    assert.deepEqual(await retryFailedCompensation(checkout.sagaId), { resumed: true });
    const reopened = await db.query.sagas.findFirst({ where: eq(sagas.id, checkout.sagaId) });
    assert.equal(reopened?.status, "compensating");
    assert.equal(reopened?.finishedAt, null);
    assert.equal((await stepRow(checkout.sagaId, "reserve-stock"))?.compensationAttempts, 0, "tentativas do zero");

    const saga = await settleSaga(checkout.sagaId);
    assert.equal(saga.status, "compensated");
    assert.equal(saga.failureCode, failed.failureCode, "o motivo é o da recusa, não o da falha técnica");
    assert.equal(await stockOf(fixture.product.id), 5, "estoque devolvido");
    assert.equal(await orderStatus(checkout.orderId), "cancelled");
    assert.deepEqual(await retryFailedCompensation(checkout.sagaId), { resumed: false }, "não está mais `failed`");
  });

  it("clique duplo retoma uma vez só; saga `failed` sem nada aplicado não volta", async () => {
    const { checkout } = await declinedCheckout();
    await db
      .update(sagaSteps)
      .set({ compensationAttempts: 3 })
      .where(and(eq(sagaSteps.sagaId, checkout.sagaId), eq(sagaSteps.name, "reserve-stock")));
    assert.equal((await settleSaga(checkout.sagaId)).status, "failed");

    const results = await Promise.all([
      retryFailedCompensation(checkout.sagaId),
      retryFailedCompensation(checkout.sagaId),
    ]);
    assert.deepEqual(results.map((result) => result.resumed).sort(), [false, true]);

    // Falhou antes de aplicar qualquer passo (definição desconhecida): tentar de novo daria no mesmo.
    const [unknown] = await db
      .insert(sagas)
      .values({
        type: "nao-existe",
        definitionVersion: 1,
        correlationId: "DYS-2026-999999",
        payload: {},
        status: "failed",
      })
      .returning({ id: sagas.id });
    assert.deepEqual(await retryFailedCompensation(unknown.id), { resumed: false });
    assert.equal((await db.query.sagas.findFirst({ where: eq(sagas.id, unknown.id) }))?.status, "failed");
  });
});
