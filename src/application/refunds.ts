/**
 * Caso de uso: estornar um pedido pelo painel — o dinheiro volta de verdade.
 *
 * Quem estorna é o serviço de pagamentos (processo e banco próprios), só por
 * mensagem: aqui não se fala com o provedor nem se lê o banco dele. Este caso
 * de uso decide SE dá para estornar e O QUE volta junto, e começa a saga de
 * estorno (`saga/definitions/refund`), que devolve o dinheiro primeiro e só
 * então o estoque, o cupom, o status do pedido e o e-mail ao cliente.
 *
 * Dois caminhos, a mesma saga:
 * - pedido pago (checkout concluído): vira reembolsado;
 * - checkout parado em `halted` depois da cobrança ("estornar e cancelar"):
 *   a saga do checkout é encerrada na mesma transação (condicional ao
 *   `halted`, como a retomada — entre Retomar e Estornar, só um vale) e o
 *   pedido, que nunca foi confirmado, vira cancelado.
 *
 * Idempotente e à prova de clique duplo: o pedido fica travado (`FOR UPDATE`)
 * enquanto se decide, um estorno que já existe é devolvido em vez de criar
 * outro, e um índice único (um estorno por pedido) segura o resto.
 */

import { db } from "@/db";
import { isOrderStatus, refundBlock } from "@/lib/order-status";
import { CHECKOUT_SAGA_TYPE } from "@/saga/definitions/checkout";
import { REFUND_SAGA_TYPE, refundReturns, type RefundSagaPayload } from "@/saga/definitions/refund";
import { getSagaByCorrelationId } from "@/saga/orchestrator";
import { closeHaltedSaga, startSaga } from "@/saga/runner";
import { lockOrderForRefund } from "@/services/orders";
import { isPaymentMethod } from "@/services/payments/contract";
import type { UseCaseHooks } from "./hooks";

export type RequestRefundInput = { orderNumber: string };

export type RequestRefundResult =
  { ok: true; sagaId: string; alreadyRequested: boolean } | { ok: false; error: string };

/** Código com que o estorno encerra a saga do checkout parada. */
export const CLOSED_BY_REFUND = "refunded";

const UNIQUE_VIOLATION = "23505";

export async function requestRefund(input: RequestRefundInput, hooks: UseCaseHooks = {}): Promise<RequestRefundResult> {
  let result: RequestRefundResult;
  try {
    result = await db.transaction(async (tx): Promise<RequestRefundResult> => {
      const order = await lockOrderForRefund(tx, input.orderNumber);
      if (!order || !isOrderStatus(order.status)) return { ok: false, error: "Pedido não encontrado." };

      const existing = await getSagaByCorrelationId(order.orderNumber, REFUND_SAGA_TYPE, tx);
      if (existing) return { ok: true, sagaId: existing.id, alreadyRequested: true };

      const checkout = await getSagaByCorrelationId(order.orderNumber, CHECKOUT_SAGA_TYPE, tx);
      const block = refundBlock(order.status, checkout?.status ?? null);
      if (block) return { ok: false, error: block };

      const halted = checkout?.status === "halted" ? checkout : null;
      if (halted) {
        const { closed } = await closeHaltedSaga(tx, halted.id, {
          code: CLOSED_BY_REFUND,
          reason: "Encerrada por Estornar e cancelar: a saga de estorno devolve o pagamento e fecha o pedido.",
        });
        if (!closed) {
          return { ok: false, error: "O checkout deste pedido foi retomado enquanto isso. Recarregue a página." };
        }
      }

      // Cupom consumido: no checkout parado, se o passo do cupom rodou de
      // verdade (pedido sem cupom o pula); no concluído, se o pedido tem cupom.
      const couponStep = halted?.steps.find((step) => step.name === "consume-coupon");
      const couponConsumed = halted
        ? couponStep?.status === "completed" && !(couponStep.output as { skipped?: boolean } | null)?.skipped
        : order.couponId != null;

      const payload: RefundSagaPayload = {
        orderId: order.id,
        orderNumber: order.orderNumber,
        customerName: order.user.name,
        customerEmail: order.user.email,
        totalCents: order.totalCents,
        paymentMethod: isPaymentMethod(order.paymentMethod) ? order.paymentMethod : null,
        ...refundReturns(
          { status: order.status, couponId: order.couponId, items: order.items },
          { couponConsumed: Boolean(couponConsumed) },
        ),
        closesCheckoutSagaId: halted?.id ?? null,
      };
      const { sagaId } = await startSaga(tx, {
        type: REFUND_SAGA_TYPE,
        correlationId: order.orderNumber,
        payload: payload as unknown as Record<string, unknown>,
      });
      return { ok: true, sagaId, alreadyRequested: false };
    });
  } catch (error) {
    // O lock do pedido serializa os pedidos de estorno; o índice único pega o
    // que escapar (um estorno por pedido): devolve o que já existe.
    if (!isUniqueViolation(error)) throw error;
    const existing = await getSagaByCorrelationId(input.orderNumber, REFUND_SAGA_TYPE);
    if (!existing) throw error;
    return { ok: true, sagaId: existing.id, alreadyRequested: true };
  }

  if (result.ok && !result.alreadyRequested) hooks.afterCommit?.();
  return result;
}

function isUniqueViolation(error: unknown): boolean {
  const code =
    (error as { code?: string } | null)?.code ?? (error as { cause?: { code?: string } } | null)?.cause?.code;
  return code === UNIQUE_VIOLATION;
}
