/**
 * Serviço de pedidos — responsabilidade única: criar o pedido e mover o
 * status dentro das transições permitidas.
 *
 * `createOrder` é a PRÉ-CONDIÇÃO da saga (o pedido nasce `pending` junto com
 * a saga e a mensagem, na mesma transação). Os passos da saga só mudam estado.
 *
 * Toda mudança de status grava um **evento de domínio** (`order_events`) na
 * mesma transação: o histórico do pedido em linguagem de negócio, que é o que
 * o cliente vê. Quem mudou o status (saga, painel) não importa para ele.
 */

import { and, asc, eq, inArray } from "drizzle-orm";
import type { Executor } from "@/db";
import { addresses, orderEvents, orderItems, orders } from "@/db/schema";
import { canTransition, ORDER_STATUS_LABELS, ORDER_STATUSES, type OrderStatus } from "@/lib/order-status";
import { PermanentError, RetryableError } from "@/shared/errors";

export type OrderLineInput = {
  productId: string;
  variantId: string | null;
  productNameSnapshot: string;
  unitPriceCents: number;
  quantity: number;
};

export type CreateOrderInput = {
  orderNumber: string;
  userId: string;
  /** Endereço de entrega — tem que pertencer ao usuário do pedido. */
  shippingAddressId: string;
  /** Cobrança; quando omitido, usa o de entrega. */
  billingAddressId?: string;
  lines: OrderLineInput[];
  couponId: string | null;
  subtotalCents: number;
  shippingCents: number;
  discountCents: number;
  totalCents: number;
};

export type CreateOrderResult = { orderId: string; addressId: string };

/** Número de pedido no formato DYS-<ano>-<6 dígitos>. Puro para poder testar. */
export function generateOrderNumber(now: Date = new Date(), random: () => number = Math.random): string {
  const digits = String(Math.floor(random() * 1_000_000)).padStart(6, "0");
  return `DYS-${now.getFullYear()}-${digits}`;
}

export async function createOrder(executor: Executor, input: CreateOrderInput): Promise<CreateOrderResult> {
  if (input.lines.length === 0) {
    throw new PermanentError("empty_order", "Pedido sem itens.");
  }

  // Confere a posse do endereço aqui também (não só na borda): pedido com
  // endereço de outra pessoa seria vazamento de dado.
  const address = await executor.query.addresses.findFirst({
    where: and(eq(addresses.id, input.shippingAddressId), eq(addresses.userId, input.userId)),
    columns: { id: true },
  });
  if (!address) {
    throw new PermanentError("address_not_found", "Endereço de entrega inválido.", {
      addressId: input.shippingAddressId,
    });
  }

  const [order] = await executor
    .insert(orders)
    .values({
      orderNumber: input.orderNumber,
      userId: input.userId,
      status: "pending",
      shippingAddressId: address.id,
      billingAddressId: input.billingAddressId ?? address.id,
      couponId: input.couponId,
      subtotalCents: input.subtotalCents,
      shippingCents: input.shippingCents,
      discountCents: input.discountCents,
      totalCents: input.totalCents,
    })
    .returning({ id: orders.id });

  await executor.insert(orderItems).values(
    input.lines.map((line) => ({
      orderId: order.id,
      productId: line.productId,
      variantId: line.variantId,
      productNameSnapshot: line.productNameSnapshot,
      unitPriceCents: line.unitPriceCents,
      quantity: line.quantity,
      totalCents: line.unitPriceCents * line.quantity,
    })),
  );
  await recordOrderEvent(executor, order.id, "placed");

  return { orderId: order.id, addressId: address.id };
}

export type OrderEventType = (typeof orderEvents.$inferInsert)["type"];
export type OrderEvent = typeof orderEvents.$inferSelect;

async function recordOrderEvent(
  executor: Executor,
  orderId: string,
  type: OrderEventType,
  data: Record<string, unknown> = {},
): Promise<void> {
  await executor.insert(orderEvents).values({ orderId, type, data });
}

/** Histórico do pedido, do mais antigo ao mais recente. */
export async function listOrderEvents(executor: Executor, orderId: string): Promise<OrderEvent[]> {
  return executor.query.orderEvents.findMany({
    where: eq(orderEvents.orderId, orderId),
    orderBy: [asc(orderEvents.occurredAt), asc(orderEvents.id)],
  });
}

/**
 * Move o status respeitando a máquina de estados. Idempotente: pedir a
 * transição para o status atual não é erro (a saga pode ser reexecutada).
 *
 * Lê, decide e grava com `WHERE status = <o que leu>`: se outra transação
 * mudou o status no meio (o painel e a saga ao mesmo tempo), o UPDATE não
 * pega linha e a decisão é refeita com o status novo — que pode virar no-op
 * ou transição inválida, mas nunca sobrescreve o que a outra gravou. A
 * máquina não tem ciclo, então isso termina.
 *
 * Com `from`, quem chama já decidiu a partir de um status (o que o painel
 * mostrou): se ele mudou, recusa em vez de refazer a decisão.
 */
export async function transitionOrder(
  executor: Executor,
  orderId: string,
  to: OrderStatus,
  options: { from?: OrderStatus } = {},
): Promise<{ changed: boolean; from: OrderStatus }> {
  for (let round = 0; round <= ORDER_STATUSES.length; round += 1) {
    const order = await findOrderStatus(executor, orderId);
    if (!order) throw new PermanentError("order_not_found", "Pedido não encontrado.", { orderId });

    const from = order.status;
    if (from === to) return { changed: false, from };
    if (options.from && from !== options.from) throw statusChanged(orderId, options.from, from);

    if (!canTransition(from, to)) {
      throw new PermanentError("invalid_order_transition", `Transição inválida: ${from} → ${to}.`, {
        orderId,
        from,
        to,
      });
    }

    const updated = await executor
      .update(orders)
      .set({ status: to, updatedAt: new Date() })
      .where(and(eq(orders.id, orderId), eq(orders.status, from)))
      .returning({ id: orders.id });
    if (updated.length === 0) continue; // mudou no meio: decide de novo com o status atual

    // `pending` é só o estado inicial: nenhuma transição volta para ele.
    if (to !== "pending") await recordOrderEvent(executor, orderId, to);
    return { changed: true, from };
  }
  throw new RetryableError("order_status_contention", "O status do pedido mudou várias vezes ao mesmo tempo.", {
    orderId,
  });
}

function statusChanged(orderId: string, expected: OrderStatus, current: OrderStatus): PermanentError {
  return new PermanentError(
    "order_status_changed",
    `O pedido mudou para "${ORDER_STATUS_LABELS[current]}" enquanto isso. Recarregue a página e confira.`,
    { orderId, expected, current },
  );
}

/** Status atual do pedido (e o número, que liga o pedido à saga dele). */
export async function findOrderStatus(executor: Executor, orderId: string) {
  return executor.query.orders.findFirst({
    where: eq(orders.id, orderId),
    columns: { id: true, status: true, orderNumber: true },
  });
}

/** Resumo do pagamento que o pedido guarda (veio na resposta do serviço de pagamentos). */
export type OrderPaymentSummary = {
  method: NonNullable<(typeof orders.$inferInsert)["paymentMethod"]>;
  status: NonNullable<(typeof orders.$inferInsert)["paymentStatus"]>;
  provider: string | null;
  transactionId: string | null;
  paidAt: Date | null;
};

/** Passo da saga: confirma o pagamento do pedido e guarda o resumo dele. */
export async function markOrderPaid(
  executor: Executor,
  orderId: string,
  payment?: OrderPaymentSummary,
): Promise<{ changed: boolean }> {
  const { changed } = await transitionOrder(executor, orderId, "paid");
  if (payment) {
    await executor
      .update(orders)
      .set({
        paymentMethod: payment.method,
        paymentStatus: payment.status,
        paymentProvider: payment.provider,
        paymentTransactionId: payment.transactionId,
        paidAt: payment.paidAt,
      })
      .where(eq(orders.id, orderId));
  }
  return { changed };
}

/**
 * Compensação: cancela o pedido. Nunca lança por estado já terminal — a
 * compensação precisa ser segura de repetir (o evento só nasce quando o
 * status muda de fato). `reason` é o código do que deu errado
 * (`payment_declined`, `out_of_stock`…), traduzido só na tela.
 */
export async function markOrderCancelled(
  executor: Executor,
  orderId: string,
  reason?: string,
): Promise<{ changed: boolean }> {
  const cancelled = await executor
    .update(orders)
    .set({ status: "cancelled", updatedAt: new Date() })
    .where(and(eq(orders.id, orderId), inArray(orders.status, ["pending", "paid", "processing"])))
    .returning({ id: orders.id });
  if (cancelled.length > 0) await recordOrderEvent(executor, orderId, "cancelled", reason ? { reason } : {});
  return { changed: cancelled.length > 0 };
}

/** Pedido do cliente com o que a página dele mostra. Pedido de outra pessoa = não existe. */
export async function findCustomerOrder(executor: Executor, orderNumber: string, userId: string) {
  return executor.query.orders.findFirst({
    where: and(eq(orders.orderNumber, orderNumber), eq(orders.userId, userId)),
    with: {
      items: true,
      shippingAddress: true,
      coupon: true,
    },
  });
}
