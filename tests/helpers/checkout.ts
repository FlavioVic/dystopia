/**
 * Monta um checkout igual ao que o caso de uso monta (pedido `pending` +
 * saga + mensagem na mesma transação), mas sem precisar de carrinho válido —
 * dá para anexar cupom esgotado, forçar o gateway simulado e a versão da saga.
 *
 * Os testes de integração usam isso para exercitar exatamente o caminho de
 * produção: `createOrder` + `startSaga`, e depois os consumidores (ou
 * `runSagaInline` para avançar um passo por vez).
 */

import { eq } from "drizzle-orm";
import { db } from "@/db";
import { cartItems, coupons, sagas } from "@/db/schema";
import { shippingFor } from "@/lib/domain/shipping";
import { CHECKOUT_SAGA_TYPE, type CheckoutSagaPayload } from "@/saga/definitions/checkout";
import { startSaga } from "@/saga/runner";
import { createAddress } from "@/services/addresses";
import { createOrder, generateOrderNumber } from "@/services/orders";
import { evaluateCoupon } from "@/services/coupons/rules";
import { TEST_PAYMENT_TOKENS, type PaymentMethod, type TestPaymentScenario } from "@/services/payments/contract";
import type { CheckoutFixture } from "./db";

export type StartedCheckout = {
  sagaId: string;
  orderId: string;
  orderNumber: string;
  totalCents: number;
  subtotalCents: number;
  discountCents: number;
  lines: CheckoutSagaPayload["lines"];
};

export async function startCheckout(
  fixture: CheckoutFixture,
  options: {
    /** Cenário do provedor simulado (vira o token de teste correspondente). */
    simulate?: TestPaymentScenario;
    useCoupon?: boolean | undefined;
    /** Simula uma saga que começou numa versão antiga da definição (em andamento num deploy). */
    definitionVersion?: number;
    /** Token do meio de pagamento (ex.: `pm_…` para o Stripe falso dos testes). */
    paymentToken?: string;
    paymentMethod?: PaymentMethod;
  } = {},
): Promise<StartedCheckout> {
  const items = await db.query.cartItems.findMany({ where: eq(cartItems.cartId, fixture.cartId) });

  const lines: CheckoutSagaPayload["lines"] = items.map((item) => ({
    productId: item.productId,
    variantId: item.variantId,
    name: "Produto de teste",
    quantity: item.quantity,
    unitPriceCents: item.unitPriceCents,
  }));

  const subtotalCents = lines.reduce((total, line) => total + line.unitPriceCents * line.quantity, 0);

  let discountCents = 0;
  let couponId: string | null = null;
  if (options.useCoupon && fixture.couponId) {
    const coupon = await db.query.coupons.findFirst({ where: eq(coupons.id, fixture.couponId) });
    const evaluation = evaluateCoupon(coupon ?? null, subtotalCents, new Date());
    // Cupom esgotado/invalido ainda é anexado de propósito em alguns testes:
    // é assim que o passo `consume-coupon` falha e a saga compensa.
    couponId = fixture.couponId;
    discountCents = evaluation.ok ? evaluation.discountCents : 0;
  }

  const shippingCents = shippingFor(subtotalCents);
  const totalCents = Math.max(0, subtotalCents - discountCents) + shippingCents;
  const orderNumber = generateOrderNumber();

  const result = await db.transaction(async (tx) => {
    const address = await createAddress(tx, fixture.userId, {
      label: "Entrega",
      recipientName: "Cliente Teste",
      street: "Rua das Flores",
      number: "123",
      complement: null,
      neighborhood: "Centro",
      city: "São Paulo",
      state: "SP",
      zipCode: "01000-000",
    });

    const { orderId } = await createOrder(tx, {
      orderNumber,
      userId: fixture.userId,
      shippingAddressId: address.id,
      lines: lines.map((line) => ({
        productId: line.productId,
        variantId: line.variantId,
        productNameSnapshot: line.name,
        unitPriceCents: line.unitPriceCents,
        quantity: line.quantity,
      })),
      couponId,
      subtotalCents,
      shippingCents,
      discountCents,
      totalCents,
    });

    const payload: CheckoutSagaPayload = {
      orderId,
      orderNumber,
      userId: fixture.userId,
      customerName: fixture.userName,
      customerEmail: fixture.userEmail,
      cartId: fixture.cartId,
      paymentMethod: options.paymentMethod ?? "pix",
      totalCents,
      couponId,
      lines,
      ...(options.simulate && options.simulate !== "approve"
        ? { paymentToken: TEST_PAYMENT_TOKENS[options.simulate] }
        : {}),
      ...(options.paymentToken ? { paymentToken: options.paymentToken } : {}),
    };

    const { sagaId } = await startSaga(tx, {
      type: CHECKOUT_SAGA_TYPE,
      correlationId: orderNumber,
      payload: payload as unknown as Record<string, unknown>,
    });
    if (options.definitionVersion !== undefined) {
      await tx.update(sagas).set({ definitionVersion: options.definitionVersion }).where(eq(sagas.id, sagaId));
    }

    return { sagaId, orderId };
  });

  return {
    sagaId: result.sagaId,
    orderId: result.orderId,
    orderNumber,
    totalCents,
    subtotalCents,
    discountCents,
    lines,
  };
}
