/**
 * Worker zumbi: o executor some no meio de um passo (pausa longa do processo,
 * máquina congelada, partição de rede), o lease vence, outro executor assume —
 * e o primeiro VOLTA, achando que o lease ainda é dele.
 *
 * Morto não volta (isso o chaos-worker cobre). Zumbi volta, e é aí que lease
 * sem fencing quebra: o que ele gravar por cima de quem assumiu, e o passo que
 * ele aplicar de novo, viram efeito em dobro.
 *
 * O ponto de pausa é um lock de linha: o teste segura o produto, o zumbi entra
 * na baixa de estoque e fica esperando. O relógio do sucessor vai além do
 * lease (`now`), sem esperar 30 s de verdade.
 */

import assert from "node:assert/strict";
import { after, beforeEach, describe, it } from "node:test";
import { and, eq, sql } from "drizzle-orm";
import { db, pgPool } from "@/db";
import { products, sagas, sagaSteps } from "@/db/schema";
import { advanceSaga, DEFAULT_SAGA_LEASE_MS } from "@/saga/orchestrator";
import { holdUntil, LeaseLostError, markFailed, persistProgress, releaseLease } from "@/saga/store";
import { paymentsDb } from "@/services/payments/db";
import { payments } from "@/services/payments/schema";
import { startCheckout } from "../helpers/checkout";
import { closeDatabase, resetDatabase, seedCheckoutFixture } from "../helpers/db";
import { settleSaga } from "../helpers/saga";

beforeEach(resetDatabase);
after(closeDatabase);

/** Espera até `count` sessões do banco ficarem paradas esperando lock. */
async function untilLockWaiters(count: number): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const result = await db.execute(
      sql`select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`,
    );
    if (Number((result.rows[0] as { n: number }).n) >= count) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`não chegou a ${count} sessão(ões) esperando lock`);
}

async function stockOf(productId: string): Promise<number> {
  const [row] = await db.select({ stock: products.stockQuantity }).from(products).where(eq(products.id, productId));
  return row.stock;
}

describe("lease da saga — o executor que perdeu o lease volta", () => {
  it("o zumbi não aplica o passo de novo nem grava por cima de quem assumiu", async () => {
    const fixture = await seedCheckoutFixture({ stock: 5, quantity: 1 });
    const checkout = await startCheckout(fixture);
    const t0 = new Date();

    // O teste segura a linha do produto: quem entrar na baixa de estoque espera.
    const holder = await pgPool.connect();
    let zombie: Promise<unknown>;
    let successor: Promise<unknown>;
    try {
      await holder.query("begin");
      await holder.query("select 1 from products where id = $1 for update", [fixture.product.id]);

      zombie = advanceSaga(checkout.sagaId, { workerId: "zumbi", now: t0 }).catch((error: unknown) => error);
      await untilLockWaiters(1);

      // O zumbi está parado no meio do passo, com o lease. O relógio do
      // sucessor já passou do lease dele: o lease venceu, o sucessor assume.
      const later = new Date(t0.getTime() + DEFAULT_SAGA_LEASE_MS + 1_000);
      successor = advanceSaga(checkout.sagaId, { workerId: "sucessor", now: later }).catch((error: unknown) => error);
      await untilLockWaiters(2);
    } finally {
      // O zumbi volta.
      await holder.query("commit");
      holder.release();
    }
    await Promise.all([zombie, successor]);

    const saga = await settleSaga(checkout.sagaId);
    assert.equal(saga.status, "completed");
    assert.equal(saga.lockedBy, null, "nenhum lease sobrou");

    assert.equal(await stockOf(fixture.product.id), 4, "uma unidade baixada, não duas");
    const [reserve] = await db
      .select()
      .from(sagaSteps)
      .where(and(eq(sagaSteps.sagaId, checkout.sagaId), eq(sagaSteps.name, "reserve-stock")));
    assert.equal(reserve.status, "completed");

    const charges = await paymentsDb.select().from(payments);
    assert.equal(charges.length, 1, "uma cobrança");
    assert.equal(charges[0].status, "paid");

    const [row] = await db.select().from(sagas).where(eq(sagas.id, checkout.sagaId));
    assert.equal(row.currentStep, saga.currentStep);
  });

  it("gravação fora de transação também confere o dono: o zumbi não solta nem regrava o lease de quem assumiu", async () => {
    const fixture = await seedCheckoutFixture({ stock: 5, quantity: 1 });
    const checkout = await startCheckout(fixture);
    const now = new Date();
    const leaseUntil = new Date(now.getTime() + DEFAULT_SAGA_LEASE_MS);
    // Quem assumiu já está no passo 2.
    await db
      .update(sagas)
      .set({ lockedBy: "sucessor", leaseUntil, currentStep: 2 })
      .where(eq(sagas.id, checkout.sagaId));

    await releaseLease(checkout.sagaId, "zumbi", now);
    await assert.rejects(persistProgress(checkout.sagaId, "zumbi", 1, {}, now), LeaseLostError);
    await assert.rejects(holdUntil(checkout.sagaId, "zumbi", now, "falha velha"), LeaseLostError);
    await assert.rejects(markFailed(checkout.sagaId, "zumbi", "falha velha", now), LeaseLostError);

    const [row] = await db.select().from(sagas).where(eq(sagas.id, checkout.sagaId));
    assert.equal(row.lockedBy, "sucessor", "o lease continua de quem assumiu");
    assert.equal(row.leaseUntil?.getTime(), leaseUntil.getTime());
    assert.equal(row.currentStep, 2, "o progresso não volta");
    assert.equal(row.status, "running");

    // O dono de verdade grava normalmente.
    await persistProgress(checkout.sagaId, "sucessor", 3, {}, now);
    await releaseLease(checkout.sagaId, "sucessor", now);
    const [after] = await db.select().from(sagas).where(eq(sagas.id, checkout.sagaId));
    assert.equal(after.currentStep, 3);
    assert.equal(after.lockedBy, null);
  });
});
