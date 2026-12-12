/**
 * O worker de verdade (o processo do `npm run worker`) nos testes de caos:
 * subir, esperar, matar — e o cenário e a conferência que os testes de caos
 * dividem (seis pedidos para cinco unidades; cada efeito uma vez só).
 */

import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import { eq, inArray, like } from "drizzle-orm";
import { db } from "@/db";
import { cartItems, coupons, notifications, orders, products, sagas } from "@/db/schema";
import { enqueue } from "@/queue";
import { SAGA_ADVANCE, SAGA_QUEUE } from "@/saga/messaging";
import { paymentsDb } from "@/services/payments/db";
import { payments } from "@/services/payments/schema";
import { startCheckout, type StartedCheckout } from "./checkout";
import { seedCheckoutFixture, type CheckoutFixture } from "./db";
import { IDLE, pendingWork } from "./saga";

const ROOT = path.resolve(import.meta.dirname, "../..");
const TERMINAL = ["completed", "compensated", "failed", "halted"];

export type Exit = { code: number | null; signal: NodeJS.Signals | null };
export type WorkerProcess = { child: ChildProcess; output: string[]; exited: Promise<Exit> };

export const CLEAN_EXIT: Exit = { code: 0, signal: null };

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Sobe um processo de worker. O ambiente é o do teste (bancos e filas de
 * teste); e-mail e cartão de verdade ficam desligados à força, porque o
 * processo lê o `.env` e o `.env` de quem roda pode ter as chaves.
 */
export function startWorker(script: "worker" | "payments-worker", env: Record<string, string> = {}): WorkerProcess {
  // Sem o NODE_TEST_CONTEXT do node:test: com ele, o filho se comporta como
  // arquivo de teste, não como o processo de produção.
  const { NODE_TEST_CONTEXT: _testContext, ...parentEnv } = process.env;
  const child = spawn(process.execPath, [path.join("src/scripts", `${script}.ts`)], {
    cwd: ROOT,
    env: {
      ...parentEnv,
      RESEND_API_KEY: "",
      STRIPE_SECRET_KEY: "",
      OPS_ALERT_TO: "",
      // Info para o teste saber quando o processo começou a consumir.
      LOG_LEVEL: "info",
      WORKER_RELAY_MS: "100",
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const output: string[] = [];
  child.stdout?.on("data", (chunk: Buffer) => output.push(chunk.toString()));
  child.stderr?.on("data", (chunk: Buffer) => output.push(chunk.toString()));
  const exited = new Promise<Exit>((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })));
  return { child, output, exited };
}

/** O worker da loja: saga e notificações, com a reconciliação de 1 em 1 s. */
export function startStoreWorker(env: Record<string, string> = {}): WorkerProcess {
  return startWorker("worker", { WORKER_QUEUES: "saga,notifications", WORKER_RECONCILE_MS: "1000", ...env });
}

export function isRunning(worker: WorkerProcess): boolean {
  return worker.child.exitCode === null && worker.child.signalCode === null;
}

export async function kill(worker: WorkerProcess, signal: NodeJS.Signals): Promise<Exit> {
  if (isRunning(worker)) worker.child.kill(signal);
  return worker.exited;
}

/** Quantas vezes o processo escreveu `text` no log. */
export function logCount(worker: WorkerProcess, text: string): number {
  return worker.output.join("").split(text).length - 1;
}

/** Espera o processo anunciar que está consumindo pela `times`-ésima vez (SIGTERM antes disso mata sem cerimônia). */
export async function waitUntilConsuming(worker: WorkerProcess, timeoutMs: number, times = 1): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (logCount(worker, "consumindo") >= times) return;
    if (!isRunning(worker)) break;
    await sleep(20);
  }
  throw new Error(`o worker não começou a consumir:\n${worker.output.join("")}`);
}

/**
 * Espera ESTE processo segurar o lease de uma saga: está no meio de um avanço.
 * O dono do lease é o id do worker (`worker-<pid>-…`), não o de um morto de
 * antes.
 */
export async function waitForLeaseHeldBy(worker: WorkerProcess, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const [held] = await db
      .select({ id: sagas.id })
      .from(sagas)
      .where(like(sagas.lockedBy, `worker-${worker.child.pid}-%`))
      .limit(1);
    if (held) return true;
    await sleep(2);
  }
  return false;
}

export async function waitForSettled(sagaIds: string[], timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const rows = await db.select({ status: sagas.status }).from(sagas).where(inArray(sagas.id, sagaIds));
    if (rows.every((row) => TERMINAL.includes(row.status))) return;
    await sleep(200);
  }
  throw new Error("as sagas não terminaram a tempo");
}

export async function waitForIdle(timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let last = await pendingWork();
  while (Date.now() < deadline) {
    if (JSON.stringify(last) === JSON.stringify(IDLE)) return;
    await sleep(200);
    last = await pendingWork();
  }
  assert.deepEqual(last, IDLE, "sobrou trabalho nas filas ou na outbox");
}

export type ChaosScenario = { fixture: CheckoutFixture; checkouts: StartedCheckout[]; sagaIds: string[] };

/**
 * Seis pedidos de duas unidades, com cupom, para dez em estoque (um não cabe),
 * e duas mensagens de avanço a mais por saga: o broker entrega em paralelo.
 */
export async function sixOrdersForFiveSlots(): Promise<ChaosScenario> {
  const fixture = await seedCheckoutFixture({
    stock: 10,
    quantity: 2,
    priceCents: 9_990,
    coupon: { discountType: "percentage", discountValue: 10, maxUsage: null },
  });
  const checkouts: StartedCheckout[] = [];
  for (let i = 0; i < 6; i++) checkouts.push(await startCheckout(fixture, { useCoupon: true }));
  const sagaIds = checkouts.map((checkout) => checkout.sagaId);
  for (const sagaId of sagaIds) {
    for (let copy = 0; copy < 2; copy++) {
      await enqueue(db, { type: SAGA_ADVANCE, queue: SAGA_QUEUE, payload: { sagaId } });
    }
  }
  return { fixture, checkouts, sagaIds };
}

/**
 * O que tem que valer no fim, por mais que o caos tenha sido: cinco pagos, um
 * desfeito, e cada efeito (estoque, cupom, cobrança, e-mail, carrinho) uma vez.
 */
export async function assertEachEffectOnce({ fixture, checkouts, sagaIds }: ChaosScenario): Promise<void> {
  const settled = await db.select().from(sagas).where(inArray(sagas.id, sagaIds));
  const byStatus = (status: string) => settled.filter((saga) => saga.status === status).length;
  assert.equal(byStatus("completed"), 5, "cinco cabem no estoque");
  assert.equal(byStatus("compensated"), 1, "o sexto desfaz");
  assert.ok(
    settled.every((saga) => saga.lockedBy === null),
    "nenhum lease sobrou",
  );

  const [product] = await db.select().from(products).where(eq(products.id, fixture.product.id));
  assert.equal(product.stockQuantity, 0, "estoque baixado uma vez por pedido pago, nunca negativo");

  const [coupon] = await db.select().from(coupons).where(eq(coupons.id, fixture.couponId!));
  assert.equal(coupon.usageCount, 5, "cupom contado uma vez por pedido pago");

  const orderRows = await db
    .select()
    .from(orders)
    .where(
      inArray(
        orders.id,
        checkouts.map((checkout) => checkout.orderId),
      ),
    );
  const paid = orderRows.filter((order) => order.status === "paid");
  assert.equal(paid.length, 5);
  assert.equal(orderRows.filter((order) => order.status === "cancelled").length, 1);

  const charges = await paymentsDb.select().from(payments);
  assert.equal(charges.length, 5, "uma cobrança por pedido pago, nenhuma para o cancelado");
  assert.ok(charges.every((charge) => charge.status === "paid"));
  assert.deepEqual(new Set(charges.map((charge) => charge.orderId)), new Set(paid.map((order) => order.id)));

  for (const order of paid) {
    const sent = await db.select().from(notifications).where(eq(notifications.correlationId, order.orderNumber));
    assert.equal(sent.length, 1, `um e-mail de confirmação para ${order.orderNumber}`);
    assert.equal(sent[0].status, "sent");
  }

  const cart = await db.select().from(cartItems).where(eq(cartItems.cartId, fixture.cartId));
  assert.equal(cart.length, 0, "carrinho esvaziado");
}
