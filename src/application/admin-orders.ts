/**
 * Caso de uso: o painel muda o status de um pedido à mão.
 *
 * Enquanto a saga do checkout pode mexer no pedido, o status é dela: é a saga
 * que confirma (pago) ou cancela (com o motivo). Mudar na mão no meio do
 * caminho criava os dois piores casos — cancelar um pedido cuja cobrança
 * aprova depois (cliente cobrado, pedido cancelado, saga parada) e marcar pago
 * um pedido que nunca foi cobrado. Por isso a mudança manual só vale quando a
 * saga não pode mais mexer no status (`manualStatusLock`, a mesma regra que a
 * tela usa para explicar), e a escrita é condicional ao status que o painel
 * mostrou: se ele mudou enquanto isso, nada é gravado.
 */

import { db } from "@/db";
import { canTransition, manualStatusLock, ORDER_STATUS_LABELS, type OrderStatus } from "@/lib/order-status";
import { getSagaByCorrelationId } from "@/saga/orchestrator";
import { findOrderStatus, transitionOrder } from "@/services/orders";
import { PermanentError } from "@/shared/errors";

export type ChangeOrderStatusInput = {
  orderId: string;
  to: OrderStatus;
  /** Status que o painel mostrou quando a pessoa escolheu `to`. */
  from?: OrderStatus;
};

export type ChangeOrderStatusResult = { ok: true } | { ok: false; error: string };

export async function changeOrderStatus(input: ChangeOrderStatusInput): Promise<ChangeOrderStatusResult> {
  const order = await findOrderStatus(db, input.orderId);
  if (!order) return { ok: false, error: "Pedido não encontrado." };

  if (input.from && input.from !== order.status) {
    return { ok: false, error: changedMeanwhile(order.status) };
  }

  const saga = await getSagaByCorrelationId(order.orderNumber);
  const lock = manualStatusLock(order.status, saga?.status ?? null);
  if (lock) return { ok: false, error: lock };

  if (order.status !== input.to && !canTransition(order.status, input.to)) {
    return {
      ok: false,
      error: `Não é possível ir de "${ORDER_STATUS_LABELS[order.status]}" para "${ORDER_STATUS_LABELS[input.to]}".`,
    };
  }

  try {
    // `from`: grava só se o status ainda é o que foi conferido aqui em cima.
    await transitionOrder(db, input.orderId, input.to, { from: order.status });
  } catch (error) {
    if (error instanceof PermanentError) return { ok: false, error: error.message };
    throw error;
  }
  return { ok: true };
}

function changedMeanwhile(current: OrderStatus): string {
  return `O pedido mudou para "${ORDER_STATUS_LABELS[current]}" enquanto isso. Recarregue a página e confira.`;
}
