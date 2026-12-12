/**
 * SAGA de estorno — devolver o dinheiro de um pedido depois do pivô do
 * checkout (versão 1). Começa pelo painel (`application/refunds`), quando
 * alguém decide estornar: o pedido pago, ou o checkout que parou em `halted`
 * depois de cobrar.
 *
 *   1. refund-payment  → payments       retentável (remoto) | estorna no provedor
 *   2. restock         → inventory      retentável | devolve as unidades
 *   3. release-coupon  → coupons        retentável | devolve o uso do cupom
 *   4. settle-order    → orders         retentável | reembolsado (ou cancelado)
 *   5. notify-refund   → notifications  retentável | e-mail ao cliente
 *
 * Tudo retentável, sem pivô nem compensação: a decisão sem volta já foi
 * tomada — por quem clicou em Estornar. Daqui para frente a saga só anda para
 * frente; o que não andar (provedor recusou o estorno, pagamentos sem a
 * cobrança, tentativas esgotadas) para em `halted`, com alerta crítico, até
 * alguém corrigir e retomar. Um pivô aqui seria pior: se ele falhasse, a saga
 * terminaria `compensated` em silêncio, com o cliente ainda cobrado.
 *
 * O dinheiro vem PRIMEIRO: estoque, cupom e status só mudam depois que
 * pagamentos confirmou o estorno. Pedido reembolsado com o dinheiro ainda na
 * loja é exatamente o que o painel fazia antes (trocava o rótulo).
 *
 * O que devolver (estoque, cupom) é decidido no começo, por quem pede o
 * estorno, e fica no payload: mercadoria despachada não volta para o estoque.
 */

import { refundReturnsGoods, type OrderStatus } from "@/lib/domain/order-status";
import { PermanentError } from "@/shared/errors";
import type { LocalStepBody, RemoteStepBody, SagaDefinition, StatusResolution, StepContext } from "@/saga/types";
import { releaseCoupon } from "@/services/coupons";
import { releaseStock } from "@/services/inventory";
import { sendRefundNotice } from "@/services/notifications";
import { markOrderRefunded } from "@/services/orders";
import {
  isPaymentMethod,
  isPaymentState,
  PAYMENT_REFUND,
  PAYMENT_STATUS,
  PAYMENTS_QUEUE,
  type PaymentMethod,
  type RefundCommand,
  type StatusCommand,
} from "@/services/payments/contract";
import { paymentIdempotencyKey } from "./checkout";

export const REFUND_SAGA_TYPE = "refund";

/** Prazo da resposta do estorno: pagamentos tenta 3 vezes em segundos e sempre responde. */
export const REFUND_REPLY_TIMEOUT_MS = 2 * 60_000;

export type RefundLine = { productId: string; variantId: string | null; quantity: number };

export type RefundSagaPayload = {
  orderId: string;
  orderNumber: string;
  customerName: string;
  customerEmail: string;
  totalCents: number;
  /** Do resumo do pedido; pedido antigo pode não ter. */
  paymentMethod: PaymentMethod | null;
  /** Unidades que voltam ao estoque (vazio = a mercadoria saiu da loja). */
  restock: RefundLine[];
  /** Cupom cujo uso volta (null = sem cupom, ou não devolve). */
  couponId: string | null;
  /** A saga do checkout que este estorno encerra, se ela estava parada. */
  closesCheckoutSagaId: string | null;
};

type Context = StepContext<RefundSagaPayload>;
type LocalStep = LocalStepBody<RefundSagaPayload>;

const NOTHING_TO_REFUND = "nothing_to_refund";

/**
 * Lê a consulta `payments.status` quando a resposta do estorno não chegou no
 * prazo. Estornada: o estorno aconteceu. Ainda paga: o comando se perdeu —
 * reenviar é seguro (mesma chave no provedor). Sem cobrança aprovada: não há
 * o que estornar, e a saga para em vez de reembolsar o pedido no escuro.
 * Só há ida (`invoke`): nada nesta saga é compensado.
 */
export function resolveRefundStatus(output: Record<string, unknown>): StatusResolution {
  const state = isPaymentState(output.state) ? output.state : "not_found";
  if (state === "refunded") return { outcome: "succeeded", output: { refunded: true } };
  if (state === "paid" || state === "authorized") return { outcome: "unknown" };
  if (state === "pending" || state === "interrupted") return { outcome: "in-progress" };
  return {
    outcome: "failed",
    code: NOTHING_TO_REFUND,
    message: "Pagamentos não tem cobrança aprovada para este pedido.",
  };
}

const refundPaymentStep = {
  name: "refund-payment",
  // Pagamentos tenta 3 vezes (segundos) antes de responder falha; ela para a
  // saga, que alguém retoma. Mais que isso passaria do prazo da resposta.
  maxAttempts: 3,
  request: (ctx: Context) => ({
    type: PAYMENT_REFUND,
    queue: PAYMENTS_QUEUE,
    payload: {
      orderId: ctx.payload.orderId,
      idempotencyKey: paymentIdempotencyKey(ctx.payload.orderNumber),
      requireCharge: true,
    } satisfies RefundCommand,
  }),
  timeoutMs: REFUND_REPLY_TIMEOUT_MS,
  status: {
    request: (ctx: Context) => ({
      type: PAYMENT_STATUS,
      queue: PAYMENTS_QUEUE,
      payload: { idempotencyKey: paymentIdempotencyKey(ctx.payload.orderNumber) } satisfies StatusCommand,
    }),
    resolve: resolveRefundStatus,
  },
} satisfies RemoteStepBody<RefundSagaPayload>;

/**
 * O que vem depois do estorno só anda se pagamentos disse que estornou.
 * `{ refunded: false }` é o que um processo de pagamentos anterior ao
 * `requireCharge` responde quando não acha a cobrança: sem esta guarda, a
 * loja reembolsaria o pedido com o dinheiro ainda nela.
 */
function assertRefunded(ctx: Context): void {
  if (ctx.context.refunded !== true) {
    throw new PermanentError(NOTHING_TO_REFUND, "Pagamentos não confirmou o estorno deste pedido.");
  }
}

const restockStep = {
  name: "restock",
  skip: (ctx) => ctx.payload.restock.length === 0,
  invoke: async (ctx, tx) => {
    assertRefunded(ctx);
    await releaseStock(tx, ctx.payload.restock);
    return { restockedLines: ctx.payload.restock.length };
  },
} satisfies LocalStep;

const releaseCouponStep = {
  name: "release-coupon",
  skip: (ctx) => ctx.payload.couponId == null,
  invoke: async (ctx, tx) => {
    assertRefunded(ctx);
    if (ctx.payload.couponId) await releaseCoupon(tx, ctx.payload.couponId);
    return { couponReleased: ctx.payload.couponId != null };
  },
} satisfies LocalStep;

const settleOrderStep = {
  name: "settle-order",
  invoke: async (ctx, tx) => {
    assertRefunded(ctx);
    const result = await markOrderRefunded(tx, ctx.payload.orderId);
    return { orderStatus: result.status };
  },
} satisfies LocalStep;

const notifyRefundStep = {
  name: "notify-refund",
  invoke: async (ctx, tx) => {
    const result = await sendRefundNotice(tx, {
      recipient: ctx.payload.customerEmail,
      orderNumber: ctx.payload.orderNumber,
      customerName: ctx.payload.customerName,
      totalCents: ctx.payload.totalCents,
      ...(ctx.payload.paymentMethod ? { paymentMethod: ctx.payload.paymentMethod } : {}),
      orderStatus: ctx.context.orderStatus === "cancelled" ? "cancelled" : "refunded",
    });
    return { notificationId: result.notificationId, duplicate: result.duplicate };
  },
} satisfies LocalStep;

export const refundSaga: SagaDefinition<RefundSagaPayload> = {
  type: REFUND_SAGA_TYPE,
  version: 1,
  steps: [
    { ...refundPaymentStep, kind: "retriable" },
    { ...restockStep, kind: "retriable" },
    { ...releaseCouponStep, kind: "retriable" },
    { ...settleOrderStep, kind: "retriable" },
    { ...notifyRefundStep, kind: "retriable" },
  ],
  parsePayload: parseRefundPayload,
};

/**
 * O que o estorno devolve, decidido por quem pede: as unidades voltam ao
 * estoque (e o uso do cupom) só se a mercadoria não saiu da loja.
 */
export function refundReturns(
  order: { status: OrderStatus; couponId: string | null; items: RefundLine[] },
  options: { couponConsumed: boolean },
): Pick<RefundSagaPayload, "restock" | "couponId"> {
  if (!refundReturnsGoods(order.status)) return { restock: [], couponId: null };
  return {
    restock: order.items.map((item) => ({
      productId: item.productId,
      variantId: item.variantId,
      quantity: item.quantity,
    })),
    couponId: options.couponConsumed ? order.couponId : null,
  };
}

// ---------------------------------------------------------------------------
// Validação do payload persistido (jsonb não tem tipo em runtime)
// ---------------------------------------------------------------------------

export function parseRefundPayload(raw: unknown): RefundSagaPayload {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw invalid("payload não é um objeto");
  const data = raw as Record<string, unknown>;
  const method = data.paymentMethod;
  if (method != null && !isPaymentMethod(method)) throw invalid("forma de pagamento inválida");
  if (typeof data.totalCents !== "number" || !Number.isFinite(data.totalCents)) throw invalid("totalCents inválido");
  if (!Array.isArray(data.restock)) throw invalid("restock não é uma lista");

  return {
    orderId: str(data.orderId, "orderId"),
    orderNumber: str(data.orderNumber, "orderNumber"),
    customerName: str(data.customerName, "customerName"),
    customerEmail: str(data.customerEmail, "customerEmail"),
    totalCents: data.totalCents,
    paymentMethod: method ?? null,
    restock: data.restock.map((raw) => {
      const line = (raw ?? {}) as Record<string, unknown>;
      if (typeof line.quantity !== "number" || !Number.isInteger(line.quantity) || line.quantity <= 0) {
        throw invalid("quantidade inválida");
      }
      return {
        productId: str(line.productId, "productId"),
        variantId: optionalStr(line.variantId),
        quantity: line.quantity,
      };
    }),
    couponId: optionalStr(data.couponId),
    closesCheckoutSagaId: optionalStr(data.closesCheckoutSagaId),
  };
}

function invalid(detail: string): PermanentError {
  return new PermanentError("invalid_payload", `Payload da saga de estorno inválido: ${detail}.`);
}

function str(value: unknown, key: string): string {
  if (typeof value !== "string" || value.length === 0) throw invalid(`${key} ausente`);
  return value;
}

function optionalStr(value: unknown): string | null {
  if (value == null) return null;
  if (typeof value !== "string" || value.length === 0) throw invalid("id opcional inválido");
  return value;
}
