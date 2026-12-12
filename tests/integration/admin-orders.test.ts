/**
 * O painel mudando o status de um pedido à mão — o caso de uso que a Server
 * Action chama. Enquanto a saga pode mexer no pedido, o status é dela: mudar
 * na mão no meio do caminho cancelava pedido de cliente cobrado ou marcava
 * pago o que nunca foi cobrado.
 */

import assert from "node:assert/strict";
import { after, beforeEach, describe, it } from "node:test";
import { eq } from "drizzle-orm";
import { changeOrderStatus } from "@/application/admin-orders";
import { requestRefund } from "@/application/refunds";
import { db } from "@/db";
import { orders, sagas } from "@/db/schema";
import { runSagaInline } from "@/saga/runner";
import { listOrderEvents } from "@/services/orders";
import { paymentsDb } from "@/services/payments/db";
import { payments } from "@/services/payments/schema";
import { startCheckout } from "../helpers/checkout";
import { closeDatabase, resetDatabase, seedCheckoutFixture } from "../helpers/db";
import { settleSaga } from "../helpers/saga";

beforeEach(resetDatabase);
after(closeDatabase);

async function orderStatus(orderId: string) {
  return (await db.query.orders.findFirst({ where: eq(orders.id, orderId) }))?.status;
}

async function waitingForPayment() {
  const fixture = await seedCheckoutFixture({ stock: 5, quantity: 1 });
  const checkout = await startCheckout(fixture);
  assert.equal((await runSagaInline(checkout.sagaId)).status, "waiting");
  return checkout;
}

describe("status do pedido pelo painel", () => {
  it("com a saga esperando o pagamento, o pedido não muda à mão — nem para cancelado, nem para pago", async () => {
    const checkout = await waitingForPayment();

    for (const to of ["cancelled", "paid"] as const) {
      const result = await changeOrderStatus({ orderId: checkout.orderId, from: "pending", to });
      assert.equal(result.ok, false, `${to} recusado enquanto a saga decide`);
      assert.match(result.ok ? "" : result.error, /andamento/);
    }
    assert.equal(await orderStatus(checkout.orderId), "pending");

    // A cobrança aprova e a saga termina como se ninguém tivesse mexido.
    const saga = await settleSaga(checkout.sagaId, { inline: false });
    assert.equal(saga.status, "completed");
    assert.equal(await orderStatus(checkout.orderId), "paid");
    const [payment] = await paymentsDb.query.payments.findMany({ where: eq(payments.orderId, checkout.orderId) });
    assert.equal(payment.status, "paid");
    assert.deepEqual(
      (await listOrderEvents(db, checkout.orderId)).map((event) => event.type),
      ["placed", "paid"],
    );
  });

  it("saga parada com o pedido ainda pendente: o painel manda retomar a saga, não mudar o status", async () => {
    const checkout = await waitingForPayment();
    await db.update(sagas).set({ status: "halted" }).where(eq(sagas.id, checkout.sagaId));

    const result = await changeOrderStatus({ orderId: checkout.orderId, to: "cancelled" });
    assert.equal(result.ok, false);
    assert.match(result.ok ? "" : result.error, /[Rr]etome/);
    assert.equal(await orderStatus(checkout.orderId), "pending");
  });

  it("com a saga concluída, o painel segue o fluxo (pago → enviado) e o histórico registra", async () => {
    const checkout = await waitingForPayment();
    assert.equal((await settleSaga(checkout.sagaId, { inline: false })).status, "completed");

    assert.deepEqual(await changeOrderStatus({ orderId: checkout.orderId, from: "paid", to: "shipped" }), {
      ok: true,
    });
    assert.equal(await orderStatus(checkout.orderId), "shipped");
    assert.deepEqual(
      (await listOrderEvents(db, checkout.orderId)).map((event) => event.type),
      ["placed", "paid", "shipped"],
    );
  });

  it("o painel decide pelo status que mostrou: se o pedido mudou enquanto isso, nada é gravado", async () => {
    const checkout = await waitingForPayment();
    assert.equal((await settleSaga(checkout.sagaId, { inline: false })).status, "completed");

    // A tela mostrava "pendente" (antes de a saga confirmar) e a pessoa escolheu cancelar.
    const result = await changeOrderStatus({ orderId: checkout.orderId, from: "pending", to: "cancelled" });
    assert.equal(result.ok, false);
    assert.match(result.ok ? "" : result.error, /mudou/);
    assert.equal(await orderStatus(checkout.orderId), "paid", "o pedido pago não foi cancelado às cegas");
  });

  it("pedido pago não vira reembolsado nem cancelado à mão: trocar o status não devolve o dinheiro", async () => {
    const checkout = await waitingForPayment();
    assert.equal((await settleSaga(checkout.sagaId, { inline: false })).status, "completed");

    for (const to of ["refunded", "cancelled"] as const) {
      const result = await changeOrderStatus({ orderId: checkout.orderId, from: "paid", to });
      assert.equal(result.ok, false, `pago → ${to} recusado`);
      assert.match(result.ok ? "" : result.error, /Estornar/);
    }
    assert.equal(await orderStatus(checkout.orderId), "paid");
    const [payment] = await paymentsDb.query.payments.findMany({ where: eq(payments.orderId, checkout.orderId) });
    assert.equal(payment.status, "paid");
    assert.deepEqual(
      (await listOrderEvents(db, checkout.orderId)).map((event) => event.type),
      ["placed", "paid"],
      "nenhum evento de reembolso sem reembolso",
    );
  });

  it("com o estorno em andamento, o status do pedido é dele", async () => {
    const checkout = await waitingForPayment();
    assert.equal((await settleSaga(checkout.sagaId, { inline: false })).status, "completed");
    assert.ok((await requestRefund({ orderNumber: checkout.orderNumber })).ok);

    const result = await changeOrderStatus({ orderId: checkout.orderId, from: "paid", to: "shipped" });
    assert.equal(result.ok, false);
    assert.match(result.ok ? "" : result.error, /estorno/i);
    assert.equal(await orderStatus(checkout.orderId), "paid");
  });
});
