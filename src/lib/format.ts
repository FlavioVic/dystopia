import { FREE_SHIPPING_MIN_CENTS } from "@/lib/domain/shipping";

export function formatPriceCents(cents: number): string {
  return (cents / 100).toLocaleString("pt-BR", {
    style: "currency",
    currency: "BRL",
  });
}

export function discountPercent(priceCents: number, compareAtCents?: number | null): number | null {
  if (!compareAtCents || compareAtCents <= priceCents) return null;
  return Math.round((1 - priceCents / compareAtCents) * 100);
}

/** Parcelamento no cartão: até 4x sem juros, a partir deste valor. */
export const INSTALLMENT_COUNT = 4;
export const INSTALLMENT_MIN_CENTS = 6000;

/** "4x de R$ 62,48 sem juros" — só faz sentido acima de um mínimo. */
export function installmentText(
  priceCents: number,
  count = INSTALLMENT_COUNT,
  minCents = INSTALLMENT_MIN_CENTS,
): string | null {
  if (priceCents < minCents) return null;
  const each = Math.ceil(priceCents / count);
  return `${count}x de ${formatPriceCents(each)} sem juros`;
}

/** Regra fictícia de frete grátis (a mesma do checkout, em `lib/domain/shipping.ts`). */
export function isFreeShipping(priceCents: number): boolean {
  return priceCents >= FREE_SHIPPING_MIN_CENTS;
}

/**
 * Nome exibido em público (avaliações): primeiro nome e inicial do último
 * sobrenome — "Ana Souza Lima" vira "Ana L.". O nome completo não precisa
 * estar na página para a avaliação valer (LGPD: necessidade).
 */
export function publicName(fullName: string): string {
  const parts = fullName.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "Cliente";
  if (parts.length === 1) return parts[0];
  return `${parts[0]} ${parts[parts.length - 1][0].toUpperCase()}.`;
}

/**
 * Nome do meio de pagamento para gente ler: o mesmo na página do pedido, no
 * painel e no e-mail. Mora aqui, num módulo puro, porque o e-mail sai do
 * serviço de notificações, que não pode importar o contrato de pagamentos
 * (serviço não importa serviço). Chave desconhecida volta como veio.
 */
const PAYMENT_METHOD_LABELS: Record<string, string> = {
  pix: "Pix",
  credit_card: "Cartão de crédito",
  boleto: "Boleto",
  paypal: "PayPal",
};

export function paymentMethodLabel(method: string): string {
  return Object.hasOwn(PAYMENT_METHOD_LABELS, method) ? PAYMENT_METHOD_LABELS[method] : method;
}
