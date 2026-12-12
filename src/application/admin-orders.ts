/**
 * Caso de uso: o painel muda o status de um pedido à mão.
 *
 * Enquanto uma saga pode mexer no pedido, o status é dela: o checkout
 * confirma (pago) ou cancela (com o motivo); o estorno reembolsa. Mudar na mão
 * no meio do caminho criava os dois piores casos — cancelar um pedido cuja
 * cobrança aprova depois (cliente cobrado, pedido cancelado, saga parada) e
 * marcar pago um pedido que nunca foi cobrado. Por isso a mudança manual só
 * vale quando nenhuma saga pode mais mexer no status (`manualStatusLock`, a
 * mesma regra que a tela usa para explicar).
 *
 * Pedido pago não vira reembolsado nem cancelado por aqui
 * (`manualTransitionBlock`): trocar o rótulo não devolve o dinheiro. Quem faz
 * isso é o estorno (`application/refunds`), pelo botão Estornar.
 *
 * A decisão roda com o pedido travado — a mesma trava do estorno, então um
 * estorno e uma mudança de status nunca se cruzam — e a escrita é condicional
 * ao status que o painel mostrou: se ele mudou enquanto isso, nada é gravado.
 */

import { db } from "@/db";
import {
  canTransition,
  manualStatusLock,
  manualTransitionBlock,
  ORDER_STATUS_LABELS,
  type OrderStatus,
} from "@/lib/domain/order-status";
import { CHECKOUT_SAGA_TYPE } from "@/saga/definitions/checkout";
import { REFUND_SAGA_TYPE } from "@/saga/definitions/refund";
import { getSagaByCorrelationId } from "@/saga/store";
import { lockOrderStatus, transitionOrder } from "@/services/orders";
import { PermanentError } from "@/shared/errors";

export type ChangeOrderStatusInput = {
  orderId: string;
  to: OrderStatus;
  /** Status que o painel mostrou quando a pessoa escolheu `to`. */
  from?: OrderStatus;
};

export type ChangeOrderStatusResult = { ok: true } | { ok: false; error: string };

export async function changeOrderStatus(input: ChangeOrderStatusInput): Promise<ChangeOrderStatusResult> {
  return db.transaction(async (tx): Promise<ChangeOrderStatusResult> => {
    const order = await lockOrderStatus(tx, input.orderId);
    if (!order) return { ok: false, error: "Pedido não encontrado." };

    if (input.from && input.from !== order.status) {
      return { ok: false, error: changedMeanwhile(order.status) };
    }

    const checkout = await getSagaByCorrelationId(order.orderNumber, CHECKOUT_SAGA_TYPE, tx);
    const refund = await getSagaByCorrelationId(order.orderNumber, REFUND_SAGA_TYPE, tx);
    const lock = manualStatusLock(order.status, checkout?.status ?? null, refund?.status ?? null);
    if (lock) return { ok: false, error: lock };

    if (order.status === input.to) return { ok: true };
    if (!canTransition(order.status, input.to)) {
      return {
        ok: false,
        error: `Não é possível ir de "${ORDER_STATUS_LABELS[order.status]}" para "${ORDER_STATUS_LABELS[input.to]}".`,
      };
    }
    const blocked = manualTransitionBlock(order.status, input.to);
    if (blocked) return { ok: false, error: blocked };

    try {
      // `from`: grava só se o status ainda é o que foi conferido aqui em cima.
      await transitionOrder(tx, input.orderId, input.to, { from: order.status });
    } catch (error) {
      if (error instanceof PermanentError) return { ok: false, error: error.message };
      throw error;
    }
    return { ok: true };
  });
}

function changedMeanwhile(current: OrderStatus): string {
  return `O pedido mudou para "${ORDER_STATUS_LABELS[current]}" enquanto isso. Recarregue a página e confira.`;
}
