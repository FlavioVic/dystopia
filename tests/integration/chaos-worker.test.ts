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
 *
 * A rede caindo (em vez do processo) está em chaos-network.test.ts.
 */

import assert from "node:assert/strict";
import { after, beforeEach, describe, it } from "node:test";
import { closeDatabase, resetDatabase } from "../helpers/db";
import {
  assertEachEffectOnce,
  CLEAN_EXIT,
  kill,
  sixOrdersForFiveSlots,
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

describe("caos — o worker morre no meio", () => {
  it("SIGKILL no meio de avanços, duplicatas e dois workers: toda saga termina e cada efeito acontece uma vez", async () => {
    const scenario = await sixOrdersForFiveSlots();

    const paymentsWorker = startWorker("payments-worker");
    const killed: WorkerProcess[] = [];
    let killsMidAdvance = 0;
    try {
      // Três rodadas: sobe um worker, espera ele pegar uma saga e mata.
      for (let round = 0; round < 3; round++) {
        const worker = startStoreWorker();
        if (await waitForLeaseHeldBy(worker, 15_000)) killsMidAdvance += 1;
        assert.deepEqual(await kill(worker, "SIGKILL"), { code: null, signal: "SIGKILL" }, "morreu pelo SIGKILL");
        killed.push(worker);
      }

      // Dois workers disputando as mesmas filas até o fim. O lease dos mortos
      // vence em 30 s (o padrão de produção): é a espera do teste.
      const survivors = [startStoreWorker(), startStoreWorker()];
      try {
        await Promise.all(survivors.map((worker) => waitUntilConsuming(worker, 20_000)));
        await waitForSettled(scenario.sagaIds, 90_000);
        await waitForIdle(15_000);
      } finally {
        const exits = await Promise.all(survivors.map((worker) => kill(worker, "SIGTERM")));
        assert.deepEqual(
          exits,
          [CLEAN_EXIT, CLEAN_EXIT],
          `SIGTERM encerra limpo:\n${survivors.flatMap((w) => w.output).join("")}`,
        );
      }
    } finally {
      await kill(paymentsWorker, "SIGTERM");
      for (const worker of killed) await kill(worker, "SIGKILL");
    }
    assert.ok(killsMidAdvance >= 1, "pelo menos uma morte caiu com o lease de uma saga na mão, em nome do worker");

    await assertEachEffectOnce(scenario);
  });
});
