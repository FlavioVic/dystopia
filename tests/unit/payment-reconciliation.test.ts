import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  findPaymentDiscrepancies,
  SNAPSHOT_MARGIN_MS,
  STUCK_CHARGE_AFTER_MS,
  type LedgerCharge,
  type OrderSnapshot,
  type SagaSnapshot,
} from "@/lib/domain/payment-reconciliation";

/**
 * A regra da conciliação, sem banco: o extrato de pagamentos (cobranças
 * aprovadas ou sem resultado) contra os pedidos e as sagas da loja, numa foto
 * tirada em `snapshotAt`.
 */

const SNAPSHOT = new Date("2026-12-11T12:00:00Z");
const before = (ms: number) => new Date(SNAPSHOT.getTime() - ms);
const LONG_AGO = before(60 * 60_000);

let sequence = 0;
function charge(orderId: string, overrides: Partial<LedgerCharge> = {}): LedgerCharge {
  sequence += 1;
  return {
    paymentId: `pay-${sequence}`,
    orderId,
    state: "paid",
    amountCents: 10_000,
    outcomeUnknown: false,
    chargedAt: LONG_AGO,
    ...overrides,
  };
}

function order(id: string, status: string, overrides: Partial<OrderSnapshot> = {}): OrderSnapshot {
  return { id, orderNumber: `DYS-${id}`, status, updatedAt: LONG_AGO, ...overrides };
}

function saga(orderId: string, role: SagaSnapshot["role"], status: string, updatedAt = LONG_AGO): SagaSnapshot {
  return { role, orderNumber: `DYS-${orderId}`, status, updatedAt };
}

function check(input: {
  charges?: LedgerCharge[];
  orders?: OrderSnapshot[];
  sagas?: SagaSnapshot[];
  erased?: string[];
}) {
  return findPaymentDiscrepancies({
    charges: input.charges ?? [],
    orders: input.orders ?? [],
    sagas: input.sagas ?? [],
    erasedOrderIds: input.erased ?? [],
    snapshotAt: SNAPSHOT,
  }).map((found) => [found.kind, found.reason, found.orderId]);
}

describe("conciliação entre pagamentos e pedidos", () => {
  it("cobrança aprovada de pedido pago com o checkout concluído: em dia", () => {
    assert.deepEqual(
      check({
        charges: [charge("a"), charge("b", { state: "authorized" })],
        orders: [order("a", "paid"), order("b", "delivered")],
        sagas: [saga("a", "checkout", "completed"), saga("b", "checkout", "completed")],
      }),
      [],
    );
  });

  it("cobrança aprovada sem pedido válido: cancelado, reembolsado, inexistente, checkout em falha ou desfeito", () => {
    assert.deepEqual(
      check({
        charges: ["a", "b", "c", "d", "e"].map((id) => charge(id)),
        orders: [order("a", "cancelled"), order("b", "refunded"), order("d", "pending"), order("e", "paid")],
        sagas: [saga("d", "checkout", "failed"), saga("e", "checkout", "compensated")],
      }),
      [
        ["charge_without_order", "order_cancelled", "a"],
        ["charge_without_order", "order_refunded", "b"],
        ["charge_without_order", "order_missing", "c"],
        ["charge_without_order", "checkout_failed", "d"],
        ["charge_without_order", "checkout_compensated", "e"],
      ],
    );
  });

  it("pedido apagado com a conta (LGPD) não é divergência: a cobrança fica como registro financeiro", () => {
    assert.deepEqual(check({ charges: [charge("a")], erased: ["a"] }), []);
  });

  it("pedido pago sem cobrança aprovada — ou com a cobrança ainda sem resultado", () => {
    assert.deepEqual(
      check({
        charges: [charge("b", { state: "pending", chargedAt: before(60_000) })],
        orders: [order("a", "shipped"), order("b", "paid")],
        sagas: [saga("a", "checkout", "completed"), saga("b", "checkout", "completed")],
      }),
      [
        ["order_without_charge", "charge_not_approved", "a"],
        ["order_without_charge", "charge_pending", "b"],
      ],
    );
  });

  it("cobrança sem resultado parada há tempo demais é divergência; a recente ainda está andando", () => {
    assert.deepEqual(
      check({
        charges: [
          charge("a", { state: "pending", outcomeUnknown: true, chargedAt: before(STUCK_CHARGE_AFTER_MS + 1) }),
          charge("b", { state: "interrupted", chargedAt: before(STUCK_CHARGE_AFTER_MS + 1) }),
          charge("c", { state: "pending", outcomeUnknown: true, chargedAt: before(60_000) }),
        ],
        orders: [order("a", "pending"), order("b", "pending"), order("c", "pending")],
        sagas: ["a", "b", "c"].map((id) => saga(id, "checkout", "running")),
      }),
      [
        ["charge_stuck", "outcome_unknown", "a"],
        ["charge_stuck", "outcome_unknown", "b"],
      ],
    );
  });

  it("estorno em andamento (ou parado) e checkout ainda decidindo ficam fora da conta", () => {
    assert.deepEqual(
      check({
        // a: cobrança aprovada, checkout encerrado (parado → estornar e cancelar), estorno andando.
        // b: pedido pago, a cobrança já voltou e o estorno ainda não reembolsou o pedido.
        // c: cobrança aprovada, pedido pendente, checkout confirmando.
        charges: [charge("a"), charge("c")],
        orders: [order("a", "pending"), order("b", "paid"), order("c", "pending")],
        sagas: [
          saga("a", "checkout", "compensated"),
          saga("a", "refund", "running"),
          saga("b", "checkout", "completed"),
          saga("b", "refund", "halted"),
          saga("c", "checkout", "running"),
        ],
      }),
      [],
    );
  });

  it("estorno concluído com a cobrança ainda aprovada é divergência", () => {
    assert.deepEqual(
      check({
        charges: [charge("a")],
        orders: [order("a", "refunded")],
        sagas: [saga("a", "checkout", "completed"), saga("a", "refund", "completed")],
      }),
      [["charge_without_order", "order_refunded", "a"]],
    );
  });

  it("o que mudou depois da foto do extrato fica para a próxima conciliação", () => {
    const fresh = before(SNAPSHOT_MARGIN_MS - 1_000);
    assert.deepEqual(
      check({
        charges: [charge("a"), charge("b")],
        orders: [
          order("a", "cancelled", { updatedAt: fresh }),
          order("b", "paid"),
          order("c", "paid", { updatedAt: fresh }),
        ],
        sagas: [saga("b", "checkout", "compensated", fresh)],
      }),
      [],
    );
  });
});
