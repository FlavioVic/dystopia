/**
 * Caos de rede: o processo de verdade do worker fica de pé, e o que quebra é a
 * rede entre ele e o Postgres ou o RabbitMQ. Um proxy TCP no meio
 * (`helpers/flaky-proxy.ts`) faz as duas falhas que importam:
 *
 * - **corte**: as conexões caem com RST e as novas são recusadas por um tempo
 *   (restart, failover). O worker tem que ficar de pé, reconectar sozinho e
 *   seguir; o que estava no meio volta pela fila;
 * - **partição**: a rede para sem fechar nada, por mais que o lease da saga.
 *   O worker isolado fica no meio de um avanço achando que o lease é dele;
 *   outro assume; quando a rede volta, as gravações atrasadas do isolado
 *   chegam de uma vez — e não podem aplicar nada de novo (fencing do lease,
 *   ver `saga/store.ts › holdLease`).
 *
 * No fim, o mesmo de chaos-worker.test.ts: cinco pagos, um desfeito, cada
 * efeito uma vez só e nada sobrando em fila.
 */

import assert from "node:assert/strict";
import { after, beforeEach, describe, it } from "node:test";
import { DEFAULT_SAGA_LEASE_MS } from "@/saga/orchestrator";
import { closeDatabase, resetDatabase } from "../helpers/db";
import { endpointOf, startFlakyProxy, type FlakyProxy } from "../helpers/flaky-proxy";
import {
  assertEachEffectOnce,
  CLEAN_EXIT,
  isRunning,
  kill,
  sixOrdersForFiveSlots,
  sleep,
  startStoreWorker,
  startWorker,
  waitForIdle,
  waitForLeaseHeldBy,
  waitForSettled,
  waitUntilConsuming,
  type WorkerProcess,
} from "../helpers/worker-process";

beforeEach(resetDatabase);
after(closeDatabase);

const env = (name: string): string => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} não definida no ambiente de teste`);
  return value;
};

/** Os dois bancos (loja e pagamentos) pelo mesmo proxy: é o mesmo servidor. */
async function databaseProxy(): Promise<{ proxy: FlakyProxy; env: Record<string, string> }> {
  const proxy = await startFlakyProxy(endpointOf(env("DATABASE_URL"), 5432));
  return {
    proxy,
    env: {
      DATABASE_URL: proxy.route(env("DATABASE_URL")),
      PAYMENTS_DATABASE_URL: proxy.route(env("PAYMENTS_DATABASE_URL")),
    },
  };
}

/** SIGTERM em todos; devolve as saídas (o teste confere que foram limpas). */
async function stopAll(workers: WorkerProcess[]): Promise<void> {
  const exits = await Promise.all(workers.map((worker) => kill(worker, "SIGTERM")));
  assert.deepEqual(
    exits,
    workers.map(() => CLEAN_EXIT),
    `SIGTERM encerra limpo:\n${workers.flatMap((worker) => worker.output).join("")}`,
  );
}

describe("caos — a rede cai", () => {
  it("banco e broker reiniciam no meio de avanços: o worker fica de pé, reconecta e cada efeito acontece uma vez", async () => {
    const scenario = await sixOrdersForFiveSlots();
    const database = await databaseProxy();
    const broker = await startFlakyProxy(endpointOf(env("RABBITMQ_URL"), 5672));

    const paymentsWorker = startWorker("payments-worker");
    const worker = startStoreWorker({ ...database.env, RABBITMQ_URL: broker.route(env("RABBITMQ_URL")) });
    try {
      await waitUntilConsuming(worker, 20_000);

      // O banco cai com o worker no meio de um avanço.
      assert.ok(await waitForLeaseHeldBy(worker, 15_000), "o corte do banco pegou o worker no meio de um avanço");
      database.proxy.cut();
      await sleep(1_500);
      database.proxy.heal();

      // Depois o broker: a sessão cai, e o worker tem que voltar a consumir.
      broker.cut();
      await sleep(1_500);
      broker.heal();
      await waitUntilConsuming(worker, 30_000, 2);

      // O lease que o worker segurava no corte do banco não foi solto (o banco
      // estava fora): vence em 30 s, o de produção, e é a espera do teste.
      await waitForSettled(scenario.sagaIds, 90_000);
      await waitForIdle(15_000);
      assert.ok(isRunning(worker), "o worker atravessou os dois cortes de pé");
    } finally {
      try {
        await stopAll([worker, paymentsWorker]);
      } finally {
        await database.proxy.close();
        await broker.close();
      }
    }

    await assertEachEffectOnce(scenario);
  });

  it("partição maior que o lease: outro worker assume, e quando a rede volta o isolado não aplica nada de novo", async () => {
    const scenario = await sixOrdersForFiveSlots();
    const database = await databaseProxy();

    const paymentsWorker = startWorker("payments-worker");
    // O isolado fala com o banco pelo proxy; o broker dele segue de pé (é a
    // partição de um lado só: ele continua recebendo mensagens).
    const isolated = startStoreWorker(database.env);
    let other: WorkerProcess | undefined;
    try {
      await waitUntilConsuming(isolated, 20_000);
      assert.ok(await waitForLeaseHeldBy(isolated, 15_000), "a partição pegou o isolado no meio de um avanço");
      database.proxy.pause();

      // Outro worker, com a rede inteira, sobe e assume quando o lease do
      // isolado vencer.
      other = startStoreWorker();
      await waitUntilConsuming(other, 20_000);
      await sleep(DEFAULT_SAGA_LEASE_MS + 5_000);

      // A rede volta: tudo o que o isolado mandou no escuro chega agora.
      database.proxy.resume();
      await waitForSettled(scenario.sagaIds, 90_000);
      await waitForIdle(15_000);
      assert.ok(isRunning(isolated), "o isolado atravessou a partição de pé");
    } finally {
      try {
        await stopAll([isolated, ...(other ? [other] : []), paymentsWorker]);
      } finally {
        await database.proxy.close();
      }
    }

    await assertEachEffectOnce(scenario);
  });
});
