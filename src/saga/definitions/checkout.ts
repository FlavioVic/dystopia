/**
 * SAGA de checkout — a orquestração do pedido (versão 2).
 *
 * O pedido nasce `pending` (junto com a saga e a mensagem, numa transação só) e
 * cada passo abaixo é atômico, de um serviço diferente:
 *
 *   1. reserve-stock      → inventory      compensável | devolve as unidades
 *   2. consume-coupon     → coupons        compensável | devolve o uso
 *   3. authorize-payment  → payments       PIVÔ (o ponto sem volta)
 *   4. confirm-order      → orders         retentável
 *   5. clear-cart         → carts          retentável
 *   6. notify-customer    → notifications  retentável
 *
 * A ordem segue o custo de desfazer. Devolver estoque e cupom é barato e
 * interno; estornar uma cobrança custa taxa e aparece na fatura do cliente.
 * Então tudo que pode falhar por regra (sem estoque, cupom esgotado) vem ANTES
 * da cobrança, e a cobrança é o pivô: recusada, desfaz cupom e estoque; aprovada,
 * a saga TEM que terminar. Os passos depois dela não desistem — tentam de novo
 * e, se não andarem, a saga para em `halted` para alguém retomar. Pedido
 * pago nunca é estornado por um erro de confirmação.
 *
 * O pagamento é um passo REMOTO: o serviço de pagamentos roda em outro
 * processo (`npm run worker:payments`) e a saga fala com ele só por mensagem,
 * pelo contrato em services/payments/contract.
 *
 * A versão 1 (cupom depois do pagamento, tudo compensável) está em
 * `checkout.v1.ts`, para as sagas que começaram nela terminarem nela.
 */

import { describeCancellation } from "@/lib/domain/order-status";
import { PermanentError } from "@/shared/errors";
import type {
  LocalStepBody,
  RemoteStepBody,
  SagaDefinition,
  StatusResolution,
  StepContext,
  StepPhase,
} from "@/saga/types";
import { clearCart } from "@/services/carts";
import { consumeCoupon, releaseCoupon } from "@/services/coupons";
import {
  isPaymentMethod,
  isPaymentState,
  isPaymentToken,
  isTestPaymentScenario,
  PAYMENT_AUTHORIZE,
  PAYMENT_REFUND,
  PAYMENT_STATUS,
  PAYMENTS_QUEUE,
  TEST_PAYMENT_TOKENS,
  type AuthorizeCommand,
  type PaymentMethod,
  type RefundCommand,
  type StatusCommand,
} from "@/services/payments/contract";
import { markOrderCancelled, markOrderPaid } from "@/services/orders";
import { releaseStock, reserveStock } from "@/services/inventory";
import { sendOrderConfirmation } from "@/services/notifications";

export const CHECKOUT_SAGA_TYPE = "checkout";

export type CheckoutSagaLine = {
  productId: string;
  variantId: string | null;
  name: string;
  quantity: number;
  unitPriceCents: number;
};

export type CheckoutSagaPayload = {
  orderId: string;
  orderNumber: string;
  userId: string;
  customerName: string;
  customerEmail: string;
  cartId: string;
  paymentMethod: PaymentMethod;
  totalCents: number;
  couponId: string | null;
  lines: CheckoutSagaLine[];
  /**
   * Token do meio de pagamento, opaco para a saga: `pm_…` (cartão no Stripe
   * Elements — não é dado de cartão) ou token de teste do modo demonstração.
   */
  paymentToken?: string;
};

/** Chave de idempotência do pagamento: estável entre tentativas do passo. */
export function paymentIdempotencyKey(orderNumber: string): string {
  return `order:${orderNumber}:payment`;
}

// Passos do checkout, sem papel: cada versão da saga diz o papel de cada um.
// A compensação mora em constante separada porque só vale onde o passo é compensável.

type LocalStep = LocalStepBody<CheckoutSagaPayload>;
type Context = StepContext<CheckoutSagaPayload>;

export const reserveStockStep = {
  name: "reserve-stock",
  invoke: async (ctx, tx) => {
    const result = await reserveStock(tx, ctx.payload.lines);
    return { reservedLines: result.reserved.length };
  },
  compensate: async (ctx, tx) => {
    await releaseStock(tx, ctx.payload.lines);
  },
} satisfies LocalStep;

export const consumeCouponStep = {
  name: "consume-coupon",
  skip: (ctx) => ctx.payload.couponId == null,
  invoke: async (ctx, tx) => {
    const couponId = ctx.payload.couponId;
    if (!couponId) return { skipped: true };
    const result = await consumeCoupon(tx, couponId);
    return { couponUsageCount: result.usageCount };
  },
  compensate: async (ctx, tx) => {
    if (ctx.payload.couponId) await releaseCoupon(tx, ctx.payload.couponId);
  },
} satisfies LocalStep;

/** Prazo da resposta da cobrança (ver `timeoutMs` do passo). */
export const PAYMENT_REPLY_TIMEOUT_MS = 2 * 60_000;

export const authorizePaymentStep = {
  name: "authorize-payment",
  request: (ctx: Context) => ({
    type: PAYMENT_AUTHORIZE,
    queue: PAYMENTS_QUEUE,
    payload: {
      orderId: ctx.payload.orderId,
      method: ctx.payload.paymentMethod,
      amountCents: ctx.payload.totalCents,
      idempotencyKey: paymentIdempotencyKey(ctx.payload.orderNumber),
      ...(ctx.payload.paymentToken ? { paymentToken: ctx.payload.paymentToken } : {}),
    } satisfies AuthorizeCommand,
  }),
  // Pagamentos tenta 3 vezes com backoff (segundos) e sempre responde; dois
  // minutos sem resposta = comando ou resposta perdidos, ou o processo fora.
  timeoutMs: PAYMENT_REPLY_TIMEOUT_MS,
  status: {
    request: (ctx: Context) => ({
      type: PAYMENT_STATUS,
      queue: PAYMENTS_QUEUE,
      payload: { idempotencyKey: paymentIdempotencyKey(ctx.payload.orderNumber) } satisfies StatusCommand,
    }),
    resolve: resolvePaymentStatus,
  },
} satisfies RemoteStepBody<CheckoutSagaPayload>;

/**
 * Lê a consulta `payments.status` quando a resposta da cobrança (ou do
 * estorno, na v1) não chegou no prazo.
 */
function withoutState(output: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(output).filter(([key]) => key !== "state"));
}

export function resolvePaymentStatus(output: Record<string, unknown>, phase: StepPhase): StatusResolution {
  const state = isPaymentState(output.state) ? output.state : "not_found";
  const paid = state === "paid" || state === "authorized";

  if (phase === "invoke") {
    if (paid) {
      // A consulta traz o mesmo resumo que a resposta da cobrança traria.
      return { outcome: "succeeded", output: withoutState(output) };
    }
    if (state === "pending") return { outcome: "in-progress" };
    // Cobrança interrompida sem resultado: reenviar com a mesma chave é o
    // que descobre (ou faz) — nunca desistir, que seria desfazer às cegas.
    if (state === "interrupted") return { outcome: "unknown" };
    if (state === "refunded") {
      return { outcome: "failed", code: "payment_refunded", message: "A cobrança já foi estornada." };
    }
    if (state === "failed") {
      // O código da recusa vem na consulta; resposta de antes dele existir, não.
      const code = typeof output.failureCode === "string" ? output.failureCode : "payment_declined";
      const message =
        typeof output.failureMessage === "string" ? output.failureMessage : "O pagamento não foi aprovado.";
      return { outcome: "failed", code, message };
    }
    // Sem registro: o comando não chegou ou foi recusado. Reenviar é seguro
    // (mesma chave de idempotência) e devolve a resposta certa nos dois casos.
    return { outcome: "unknown" };
  }

  // Estorno (só a v1 compensa a cobrança).
  if (state === "refunded" || state === "not_found" || state === "failed") return { outcome: "succeeded", output: {} };
  if (state === "pending" || state === "interrupted") return { outcome: "in-progress" };
  return { outcome: "unknown" }; // ainda cobrado: manda o estorno de novo
}

/** Estorno: só existe na v1, em que o pagamento ainda era compensável. */
export function refundPaymentRequest(ctx: Context) {
  return {
    type: PAYMENT_REFUND,
    queue: PAYMENTS_QUEUE,
    payload: {
      orderId: ctx.payload.orderId,
      idempotencyKey: paymentIdempotencyKey(ctx.payload.orderNumber),
    } satisfies RefundCommand,
  };
}

export const confirmOrderStep = {
  name: "confirm-order",
  invoke: async (ctx, tx) => {
    // O resumo veio na resposta da cobrança (saída do passo de pagamento, no
    // contexto da saga): o pedido guarda o que mostra, sem ler pagamentos.
    const result = await markOrderPaid(tx, ctx.payload.orderId, paymentSummaryFrom(ctx.context, ctx.payload));
    return { orderConfirmed: result.changed };
  },
} satisfies LocalStep;

/** Resumo da cobrança a partir da resposta de `payments.authorize` (ou da consulta de status). */
export function paymentSummaryFrom(context: Record<string, unknown>, payload: CheckoutSagaPayload) {
  const text = (value: unknown) => (typeof value === "string" && value.length > 0 ? value : null);
  const paidAt = text(context.paidAt);
  return {
    // Resposta gravada antes de o resumo existir (saga em andamento no deploy)
    // só tinha a transação: o resto vem do próprio pedido.
    method: isPaymentMethod(context.method) ? context.method : payload.paymentMethod,
    status: "paid" as const,
    provider: text(context.provider),
    transactionId: text(context.transactionId),
    paidAt: paidAt ? new Date(paidAt) : null,
  };
}

export const clearCartStep = {
  name: "clear-cart",
  invoke: async (ctx, tx) => {
    const result = await clearCart(tx, ctx.payload.cartId);
    return { cartItemsRemoved: result.removed };
  },
} satisfies LocalStep;

export const notifyCustomerStep = {
  name: "notify-customer",
  invoke: async (ctx, tx) => {
    const result = await sendOrderConfirmation(tx, {
      orderNumber: ctx.payload.orderNumber,
      recipient: ctx.payload.customerEmail,
      customerName: ctx.payload.customerName,
      totalCents: ctx.payload.totalCents,
      paymentMethod: ctx.payload.paymentMethod,
      items: ctx.payload.lines.map((line) => ({
        name: line.name,
        quantity: line.quantity,
        unitPriceCents: line.unitPriceCents,
      })),
    });
    return { notificationId: result.notificationId, duplicate: result.duplicate };
  },
} satisfies LocalStep;

/**
 * Fim do caminho triste, igual nas duas versões: o pedido não pode ficar preso
 * em `pending`, e o evento de cancelamento leva o código do motivo — é dele que
 * a página do cliente tira o "por quê".
 */
export const cancelOrderOnCompensated: NonNullable<SagaDefinition<CheckoutSagaPayload>["onCompensated"]> = async (
  ctx,
  tx,
  failure,
) => {
  await markOrderCancelled(tx, ctx.payload.orderId, failure.code);
};

export const checkoutSaga: SagaDefinition<CheckoutSagaPayload> = {
  type: CHECKOUT_SAGA_TYPE,
  version: 2,
  maxAttemptsPerStep: 3,
  steps: [
    { ...reserveStockStep, kind: "compensatable" },
    { ...consumeCouponStep, kind: "compensatable" },
    { ...authorizePaymentStep, kind: "pivot" },
    { ...confirmOrderStep, kind: "retriable" },
    { ...clearCartStep, kind: "retriable" },
    { ...notifyCustomerStep, kind: "retriable" },
  ],
  parsePayload: parseCheckoutPayload,
  describeFailure: describeCancellation,
  onCompensated: cancelOrderOnCompensated,
};

// ---------------------------------------------------------------------------
// Validação do payload persistido (jsonb não tem tipo em runtime)
// ---------------------------------------------------------------------------

export function parseCheckoutPayload(raw: unknown): CheckoutSagaPayload {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw invalid("payload não é um objeto");
  }
  const data = raw as Record<string, unknown>;

  const payload: CheckoutSagaPayload = {
    orderId: str(data, "orderId"),
    orderNumber: str(data, "orderNumber"),
    userId: str(data, "userId"),
    customerName: str(data, "customerName"),
    customerEmail: str(data, "customerEmail"),
    cartId: str(data, "cartId"),
    paymentMethod: paymentMethod(data.paymentMethod),
    totalCents: int(data, "totalCents"),
    couponId: optionalStr(data.couponId),
    lines: lines(data.lines),
    ...paymentTokenOf(data),
  };

  if (payload.lines.length === 0) throw invalid("pedido sem itens");
  return payload;
}

/**
 * Token do pagamento. Saga gravada antes do token existir tinha `simulate` e
 * `cardPaymentMethodId`: vira o token equivalente (cenário de teste antes do
 * cartão, como o modo demonstração fazia).
 */
function paymentTokenOf(data: Record<string, unknown>): { paymentToken?: string } {
  if (isTestPaymentScenario(data.simulate) && data.simulate !== "approve") {
    return { paymentToken: TEST_PAYMENT_TOKENS[data.simulate] };
  }
  const token = data.paymentToken ?? data.cardPaymentMethodId;
  if (token === undefined) return {};
  if (!isPaymentToken(token)) throw invalid("token de pagamento inválido");
  return { paymentToken: token };
}

function invalid(detail: string): PermanentError {
  return new PermanentError("invalid_payload", `Payload da saga inválido: ${detail}.`);
}

function str(data: Record<string, unknown>, key: string): string {
  const value = data[key];
  if (typeof value !== "string" || value.length === 0) throw invalid(`${key} ausente`);
  return value;
}

function optionalStr(value: unknown): string | null {
  if (value == null) return null;
  if (typeof value !== "string" || value.length === 0) throw invalid("id opcional inválido");
  return value;
}

function int(data: Record<string, unknown>, key: string): number {
  const value = data[key];
  if (typeof value !== "number" || !Number.isFinite(value)) throw invalid(`${key} inválido`);
  return value;
}

function paymentMethod(value: unknown): PaymentMethod {
  if (!isPaymentMethod(value)) throw invalid("forma de pagamento inválida");
  return value;
}

function lines(value: unknown): CheckoutSagaLine[] {
  if (!Array.isArray(value)) throw invalid("lines não é uma lista");
  return value.map((raw) => {
    if (!raw || typeof raw !== "object") throw invalid("item inválido");
    const line = raw as Record<string, unknown>;
    const quantity = int(line, "quantity");
    if (quantity <= 0) throw invalid("quantidade inválida");
    return {
      productId: str(line, "productId"),
      variantId: optionalStr(line.variantId),
      name: str(line, "name"),
      quantity,
      unitPriceCents: int(line, "unitPriceCents"),
    };
  });
}
