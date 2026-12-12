/**
 * Conciliação entre pagamentos e pedidos — a regra, como função pura.
 *
 * Entra a foto do extrato de pagamentos (cobranças aprovadas ou sem
 * resultado, ver `payments.ledger`) e o que a loja sabe dos mesmos pedidos
 * (status, sagas do checkout e do estorno, pedidos apagados com a conta).
 * Sai a lista de divergências — cada uma é dinheiro no lugar errado:
 *
 * - `charge_without_order`: cobrança aprovada, mas o pedido não ficou com a
 *   loja (cancelado, reembolsado, inexistente, ou o checkout falhou ou foi
 *   desfeito). O cliente pagou por nada.
 * - `order_without_charge`: pedido pago (ou em diante) sem cobrança aprovada.
 *   A loja vai despachar o que não recebeu.
 * - `charge_stuck`: cobrança sem resultado há tempo demais — ninguém sabe se
 *   o provedor cobrou, e quem pediu já devia ter perguntado.
 *
 * O que ainda está andando não é divergência: checkout decidindo, estorno em
 * andamento ou parado (o alerta dele é outro), e qualquer pedido ou saga que
 * mudou depois da foto (com folga para o relógio) — a próxima conciliação vê.
 */

import { REVENUE_STATUSES } from "./order-status";

/** Folga entre a foto do extrato e o que a loja mudou: menos que isso, fica para a próxima. */
export const SNAPSHOT_MARGIN_MS = 60_000;
/** Cobrança sem resultado por mais que isso é divergência (a saga pergunta em 2, 4, 8 min). */
export const STUCK_CHARGE_AFTER_MS = 30 * 60_000;

export type LedgerCharge = {
  paymentId: string;
  orderId: string;
  /** `authorized`, `paid`, `pending` ou `interrupted` (o extrato só traz esses). */
  state: string;
  amountCents: number;
  outcomeUnknown: boolean;
  chargedAt: Date;
};

export type OrderSnapshot = { id: string; orderNumber: string; status: string; updatedAt: Date };

/** A saga mais recente de cada papel (checkout, estorno) de um pedido. */
export type SagaSnapshot = { role: "checkout" | "refund"; orderNumber: string; status: string; updatedAt: Date };

export type DiscrepancyKind = "charge_without_order" | "order_without_charge" | "charge_stuck";

export type Discrepancy = {
  kind: DiscrepancyKind;
  reason:
    | "order_missing"
    | "order_cancelled"
    | "order_refunded"
    | "checkout_failed"
    | "checkout_compensated"
    | "charge_not_approved"
    | "charge_pending"
    | "outcome_unknown";
  orderId: string;
  /** null quando o pedido não existe na loja. */
  orderNumber: string | null;
  paymentId: string | null;
  amountCents: number | null;
};

export const DISCREPANCY_REASON_LABELS: Record<Discrepancy["reason"], string> = {
  order_missing: "pedido inexistente",
  order_cancelled: "pedido cancelado",
  order_refunded: "pedido reembolsado",
  checkout_failed: "checkout com compensação falha",
  checkout_compensated: "checkout desfeito",
  charge_not_approved: "sem cobrança aprovada",
  charge_pending: "cobrança ainda sem resultado",
  outcome_unknown: "resultado desconhecido no provedor",
};

const APPROVED = new Set(["paid", "authorized"]);
const UNRESOLVED = new Set(["pending", "interrupted"]);
const REVENUE = new Set<string>(REVENUE_STATUSES);
const IN_FLIGHT = new Set(["running", "compensating"]);

export function findPaymentDiscrepancies(input: {
  charges: LedgerCharge[];
  orders: OrderSnapshot[];
  sagas: SagaSnapshot[];
  erasedOrderIds: Iterable<string>;
  snapshotAt: Date;
}): Discrepancy[] {
  const cutoff = input.snapshotAt.getTime() - SNAPSHOT_MARGIN_MS;
  const erased = new Set(input.erasedOrderIds);
  const ordersById = new Map(input.orders.map((order) => [order.id, order]));
  const sagasOf = new Map<string, Partial<Record<SagaSnapshot["role"], SagaSnapshot>>>();
  for (const saga of input.sagas) {
    const entry = sagasOf.get(saga.orderNumber) ?? {};
    entry[saga.role] = saga;
    sagasOf.set(saga.orderNumber, entry);
  }
  const chargesByOrder = new Map<string, LedgerCharge[]>();
  for (const charge of input.charges) {
    chargesByOrder.set(charge.orderId, [...(chargesByOrder.get(charge.orderId) ?? []), charge]);
  }

  /** Mudou depois da foto, ou ainda está sendo decidido: fica para a próxima. */
  const unsettled = (order: OrderSnapshot | undefined) => {
    if (!order) return false;
    if (order.updatedAt.getTime() > cutoff) return true;
    const { checkout, refund } = sagasOf.get(order.orderNumber) ?? {};
    if (checkout && (IN_FLIGHT.has(checkout.status) || checkout.updatedAt.getTime() > cutoff)) return true;
    // Estorno pedido e ainda não concluído: o alerta é dele (parado), não daqui.
    if (refund && (refund.status !== "completed" || refund.updatedAt.getTime() > cutoff)) return true;
    return false;
  };

  const found: Discrepancy[] = [];
  const of = (
    kind: DiscrepancyKind,
    reason: Discrepancy["reason"],
    orderId: string,
    order: OrderSnapshot | undefined,
    charge: LedgerCharge | null,
  ): Discrepancy => ({
    kind,
    reason,
    orderId,
    orderNumber: order?.orderNumber ?? null,
    paymentId: charge?.paymentId ?? null,
    amountCents: charge?.amountCents ?? null,
  });

  for (const charge of input.charges) {
    const order = ordersById.get(charge.orderId);
    if (erased.has(charge.orderId)) continue;

    if (UNRESOLVED.has(charge.state)) {
      if (input.snapshotAt.getTime() - charge.chargedAt.getTime() > STUCK_CHARGE_AFTER_MS) {
        found.push(of("charge_stuck", "outcome_unknown", charge.orderId, order, charge));
      }
      continue;
    }
    if (!APPROVED.has(charge.state) || unsettled(order)) continue;

    if (!order) {
      found.push(of("charge_without_order", "order_missing", charge.orderId, order, charge));
      continue;
    }
    const checkout = sagasOf.get(order.orderNumber)?.checkout;
    if (order.status === "cancelled") {
      found.push(of("charge_without_order", "order_cancelled", order.id, order, charge));
    } else if (order.status === "refunded") {
      found.push(of("charge_without_order", "order_refunded", order.id, order, charge));
    } else if (checkout?.status === "failed") {
      found.push(of("charge_without_order", "checkout_failed", order.id, order, charge));
    } else if (checkout?.status === "compensated") {
      found.push(of("charge_without_order", "checkout_compensated", order.id, order, charge));
    }
  }

  for (const order of input.orders) {
    if (!REVENUE.has(order.status) || unsettled(order)) continue;
    const charges = chargesByOrder.get(order.id) ?? [];
    if (charges.some((charge) => APPROVED.has(charge.state))) continue;
    // A cobrança sem resultado e velha já virou `charge_stuck`; aqui só a recente.
    const unresolved = charges.find((charge) => UNRESOLVED.has(charge.state));
    if (unresolved && input.snapshotAt.getTime() - unresolved.chargedAt.getTime() > STUCK_CHARGE_AFTER_MS) continue;
    found.push(
      of(
        "order_without_charge",
        unresolved ? "charge_pending" : "charge_not_approved",
        order.id,
        order,
        unresolved ?? null,
      ),
    );
  }

  return found;
}
