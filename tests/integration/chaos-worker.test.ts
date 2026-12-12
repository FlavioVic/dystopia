/**
 * Caos: o worker de verdade (o processo do `npm run worker`) morto com SIGKILL
 * no meio de um avanço de saga, avanços em dobro na fila e dois workers
 * disputando as mesmas mensagens. Nada de handler em memória: é o mesmo
 * processo que roda em produção, falando com o Postgres e o RabbitMQ de teste.
 *
 * O que tem que valer no fim, por mais que o processo morra:
 * - toda saga termina (o lease do morto vence, a reconciliação reenfileira, e
 *   a mensagem sem ack volta do broker);
 * - cada efeito acontece uma vez só: estoque, cupom, cobrança, e-mail,
 *   carrinho;
 * - seis pedidos para cinco unidades: cinco pagos, um cancelado, e o estoque
 *   nunca fica negativo;
 * - nada sobra em fila nenhuma, nem na DLQ.
 *
 * O processo de pagamentos fica de pé o tempo todo: matá-lo no meio de uma
 * cobrança faz a cobrança esperar o claim de 60 s, coberto por
 * payment-charge.test.ts sem precisar de relógio de verdade.
 */

import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import { after, beforeEach, describe, it } from "node:test";
import { and, eq, gt, inArray, isNotNull, ne } from "drizzle-orm";
import { db } from "@/db";
import { cartItems, coupons, notifications, orders, products, sagas } from "@/db/schema";
import { enqueue } from "@/queue";
import { SAGA_ADVANCE, SAGA_QUEUE } from "@/saga/messaging";
import { paymentsDb } from "@/services/payments/db";
import { payments } from "@/services/payments/schema";
import { startCheckout, type StartedCheckout } from "../helpers/checkout";
import { closeDatabase, resetDatabase, seedCheckoutFixture } from "../helpers/db";
import { IDLE, pendingWork } from "../helpers/saga";

beforeEach(resetDatabase);
after(closeDatabase);

const ROOT = path.resolve(import.meta.dirname, "../..");
/** O lease padrão de produção (`DEFAULT_SAGA_LEASE_MS`): o worker não muda. */
const LEASE_MS = 30_000;
const TERMINAL = ["completed", "compensated", "failed", "halted"];
/** Quem segura a saga no backoff de um retry (não é um worker trabalhando). */
const BACKOFF_HOLDER = "backoff";

type Exit = { code: number | null; signal: NodeJS.Signals | null };
type Worker = { child: ChildProcess; output: string[]; exited: Promise<Exit> };

/**
 * Sobe um processo de worker. O ambiente é o do teste (bancos e filas de
 * teste); e-mail e cartão de verdade ficam desligados à força, porque o
 * processo lê o `.env` e o `.env` de quem roda pode ter as chaves.
 */
function startWorker(script: "worker" | "payments-worker", env: Record<string, string> = {}): Worker {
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
function startStoreWorker(): Worker {
  return startWorker("worker", { WORKER_QUEUES: "saga,notifications", WORKER_RECONCILE_MS: "1000" });
}

async function kill(worker: Worker, signal: NodeJS.Signals): Promise<Exit> {
  if (worker.child.exitCode === null && worker.child.signalCode === null) worker.child.kill(signal);
  return worker.exited;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Espera o processo anunciar que está consumindo (SIGTERM antes disso mata sem cerimônia). */
async function waitUntilConsuming(worker: Worker, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (worker.output.join("").includes("consumindo")) return;
    if (worker.child.exitCode !== null) break;
    await sleep(20);
  }
  throw new Error(`o worker não começou a consumir:\n${worker.output.join("")}`);
}

/**
 * Espera alguma saga ser pega DEPOIS de `since` — o worker da rodada está no
 * meio de um avanço. O dono gravado no lease não serve para separar: o
 * handler da fila não passa o id do worker. Quem pegou depois de `since` tem o
 * lease vencendo depois de `since + LEASE_MS`; o lease de um morto de antes,
 * não.
 */
async function waitForFreshLease(since: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const [held] = await db
      .select({ id: sagas.id })
      .from(sagas)
      .where(
        and(
          isNotNull(sagas.lockedBy),
          ne(sagas.lockedBy, BACKOFF_HOLDER),
          gt(sagas.leaseUntil, new Date(since + LEASE_MS)),
        ),
      )
      .limit(1);
    if (held) return true;
    await sleep(2);
  }
  return false;
}

async function waitForSettled(sagaIds: string[], timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const rows = await db.select({ status: sagas.status }).from(sagas).where(inArray(sagas.id, sagaIds));
    if (rows.every((row) => TERMINAL.includes(row.status))) return;
    await sleep(200);
  }
  throw new Error("as sagas não terminaram a tempo");
}

async function waitForIdle(timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let last = await pendingWork();
  while (Date.now() < deadline) {
    if (JSON.stringify(last) === JSON.stringify(IDLE)) return;
    await sleep(200);
    last = await pendingWork();
  }
  assert.deepEqual(last, IDLE, "sobrou trabalho nas filas ou na outbox");
}

describe("caos — o worker morre no meio", () => {
  it("SIGKILL no meio de avanços, duplicatas e dois workers: toda saga termina e cada efeito acontece uma vez", async () => {
    const fixture = await seedCheckoutFixture({
      stock: 10,
      quantity: 2,
      priceCents: 9_990,
      coupon: { discountType: "percentage", discountValue: 10, maxUsage: null },
    });
    // Seis pedidos de duas unidades para dez em estoque: um não cabe.
    const checkouts: StartedCheckout[] = [];
    for (let i = 0; i < 6; i++) checkouts.push(await startCheckout(fixture, { useCoupon: true }));
    const sagaIds = checkouts.map((checkout) => checkout.sagaId);
    // Duas mensagens de avanço a mais por saga: o broker entrega em paralelo.
    for (const sagaId of sagaIds) {
      for (let copy = 0; copy < 2; copy++) {
        await enqueue(db, { type: SAGA_ADVANCE, queue: SAGA_QUEUE, payload: { sagaId } });
      }
    }

    const paymentsWorker = startWorker("payments-worker");
    const killed: Worker[] = [];
    let killsMidAdvance = 0;
    try {
      // Três rodadas: sobe um worker, espera ele pegar uma saga e mata.
      for (let round = 0; round < 3; round++) {
        const since = Date.now();
        const worker = startStoreWorker();
        if (await waitForFreshLease(since, 15_000)) killsMidAdvance += 1;
        assert.deepEqual(await kill(worker, "SIGKILL"), { code: null, signal: "SIGKILL" }, "morreu pelo SIGKILL");
        killed.push(worker);
      }

      // Dois workers disputando as mesmas filas até o fim. O lease dos mortos
      // vence em 30 s (o padrão de produção): é a espera do teste.
      const survivors = [startStoreWorker(), startStoreWorker()];
      try {
        await Promise.all(survivors.map((worker) => waitUntilConsuming(worker, 20_000)));
        await waitForSettled(sagaIds, 90_000);
        await waitForIdle(15_000);
      } finally {
        const exits = await Promise.all(survivors.map((worker) => kill(worker, "SIGTERM")));
        const clean = { code: 0, signal: null };
        assert.deepEqual(
          exits,
          [clean, clean],
          `SIGTERM encerra limpo:\n${survivors.flatMap((w) => w.output).join("")}`,
        );
      }
    } finally {
      await kill(paymentsWorker, "SIGTERM");
      for (const worker of killed) await kill(worker, "SIGKILL");
    }
    assert.ok(killsMidAdvance >= 1, "pelo menos uma morte caiu com o lease de uma saga na mão");

    // --- o que tem que valer --------------------------------------------------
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
  });
});
