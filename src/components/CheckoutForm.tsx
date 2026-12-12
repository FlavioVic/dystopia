"use client";

import Image from "next/image";
import { Field, buttonPrimary, inputClass } from "@/components/Kit";
import { useFocusFirstError } from "@/components/useFocusFirstError";
import { useActionState, useEffect, useRef, useState, useTransition, type FormEvent } from "react";
import { StripeCardField, type StripeCardHandle } from "@/components/StripeCardField";
import { placeOrder, validateCoupon } from "@/lib/actions/checkout";
import { shippingFor, type CouponResult } from "@/lib/shipping";
import type { PriceChange } from "@/lib/catalog-rules";
import { formatPriceCents } from "@/lib/format";
import { DemoAccountNotice } from "@/components/DemoAccountNotice";

export type SavedAddress = {
  id: string;
  label: string;
  recipientName: string;
  line: string;
  isDefault: boolean;
};

type Line = {
  itemId: string;
  name: string;
  variantName: string | null;
  quantity: number;
  unitPriceCents: number;
  lineTotalCents: number;
  imageUrl: string | null;
  /** Mudou de preço desde que entrou no carrinho (o total já é o de agora). */
  priceChange: PriceChange | null;
};

const methods = [
  { id: "pix", label: "Pix", hint: "aprovação na hora" },
  { id: "credit_card", label: "Cartão", hint: "até 4x sem juros" },
  { id: "boleto", label: "Boleto", hint: "vence em 3 dias" },
];

// Cenários de TEST_PAYMENT_TOKENS (services/payments/contract); o texto diz o que a
// saga vai fazer, que é o ponto da demonstração.
const simulations = [
  { id: "approve", label: "Aprovar", hint: "caminho feliz: os 6 passos concluem" },
  { id: "decline", label: "Recusar pagamento", hint: "falha permanente: a reserva de estoque é desfeita" },
  { id: "flaky_once", label: "Gateway instável", hint: "falha uma vez, a fila tenta de novo e aprova" },
  { id: "unavailable", label: "Gateway fora do ar", hint: "esgota as tentativas com backoff e desfaz tudo" },
];

export function CheckoutForm({
  defaultName,
  lines,
  subtotalCents,
  savedAddresses = [],
  simulationEnabled = false,
  stripePublishableKey = null,
  demoAccount = false,
}: {
  defaultName: string;
  lines: Line[];
  subtotalCents: number;
  savedAddresses?: SavedAddress[];
  simulationEnabled?: boolean;
  /** Com chave, cartão vai pelo Stripe Elements; sem, segue no simulado. */
  stripePublishableKey?: string | null;
  /** Conta demo: avisa que endereço e pedido ficam à vista de outros visitantes. */
  demoAccount?: boolean;
}) {
  const [state, formAction, pending] = useActionState(placeOrder, undefined);
  const formRef = useRef<HTMLFormElement>(null);
  useFocusFirstError(formRef, state);
  const [method, setMethod] = useState(methods[0].id);
  const cardRef = useRef<StripeCardHandle>(null);
  const [cardError, setCardError] = useState<string | null>(null);
  const [tokenizing, startTokenizing] = useTransition();
  const stripeCard = method === "credit_card" && stripePublishableKey != null;

  // Cartão no Stripe: antes da Server Action, troca o cartão por um token
  // (`pm_…`) no navegador. O resto dos métodos segue o `action` normal.
  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    if (!stripeCard) return;
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    setCardError(null);
    startTokenizing(async () => {
      const result = await cardRef.current?.createPaymentMethod();
      if (!result || "error" in result) {
        setCardError(result?.error ?? "Não foi possível validar o cartão.");
        return;
      }
      data.set("cardPaymentMethodId", result.id);
      startTokenizing(() => formAction(data));
    });
  }
  // Começa no endereço padrão (ou no primeiro salvo); sem nada salvo, no formulário.
  const [addressChoice, setAddressChoice] = useState<string>(
    savedAddresses.find((address) => address.isDefault)?.id ?? savedAddresses[0]?.id ?? "new",
  );
  const [couponCode, setCouponCode] = useState("");
  const [coupon, setCoupon] = useState<CouponResult | null>(null);
  const [couponPending, startCoupon] = useTransition();

  // Prévia: a mesma regra do servidor (`shippingFor`), que recalcula tudo e
  // recusa a compra se o total dele não bater com o mostrado aqui.
  const discount = coupon?.ok ? (coupon.discountCents ?? 0) : 0;
  const shipping = shippingFor(subtotalCents);
  const total = Math.max(0, subtotalCents - discount) + shipping;
  const appliedCode = coupon?.ok ? coupon.code : undefined;

  // Preço mudou e a página recarregou com outro subtotal: o desconto do cupom
  // aplicado é recalculado no servidor, para o total da tela seguir certo.
  const shownSubtotal = useRef(subtotalCents);
  useEffect(() => {
    if (shownSubtotal.current === subtotalCents) return;
    shownSubtotal.current = subtotalCents;
    if (appliedCode) startCoupon(async () => setCoupon(await validateCoupon(appliedCode, subtotalCents)));
  }, [subtotalCents, appliedCode]);

  function applyCoupon() {
    if (!couponCode.trim()) return;
    startCoupon(async () => setCoupon(await validateCoupon(couponCode, subtotalCents)));
  }

  const err = state?.errors ?? {};
  // Recusa devolve o que foi digitado: o React limpa o formulário depois da action.
  const typed = state?.values ?? {};

  return (
    <form
      ref={formRef}
      action={formAction}
      onSubmit={handleSubmit}
      className="mx-auto max-w-site px-4 py-12 sm:px-6 lg:px-8"
    >
      <p className="label text-foreground-muted">Aquisição / Protocolo de compra</p>
      <h1 className="display-2 mt-4 text-[26px] leading-[34px] sm:text-[40px] sm:leading-[48px]">Aquisição</h1>
      {demoAccount ? <DemoAccountNotice className="mt-4" /> : null}

      {state?.message ? (
        <p role="alert" className="mt-4 bg-signal px-4 py-3 text-sm text-on-signal">
          {state.message}
        </p>
      ) : null}

      <div className="mt-8 grid gap-8 lg:grid-cols-[1fr_22rem]">
        <div className="flex flex-col gap-8">
          {/* Endereço */}
          <section className="border border-border-faint bg-background-elevated p-6">
            <h2 className="label text-foreground-muted">01 / Destino da entrega</h2>

            {savedAddresses.length > 0 ? (
              <div className="mt-4 flex flex-col gap-2">
                {savedAddresses.map((address) => (
                  <label
                    key={address.id}
                    className="flex cursor-pointer items-start gap-2.5 rounded-xl border border-border p-3 transition-colors has-[:checked]:border-foreground"
                  >
                    <input
                      type="radio"
                      name="addressChoice"
                      value={address.id}
                      checked={addressChoice === address.id}
                      onChange={() => setAddressChoice(address.id)}
                      className="mt-0.5 accent-[var(--foreground)]"
                    />
                    <span className="min-w-0">
                      <span className="flex flex-wrap items-center gap-2 text-sm font-medium">
                        {address.label}
                        {address.isDefault ? <span className="dys-label dys-label--notice">Padrão</span> : null}
                      </span>
                      <span className="block text-[11px] text-foreground-muted">{address.recipientName}</span>
                      <span className="block text-[11px] text-foreground-muted">{address.line}</span>
                    </span>
                  </label>
                ))}

                <label className="flex cursor-pointer items-center gap-2.5 rounded-xl border border-border p-3 transition-colors has-[:checked]:border-foreground">
                  <input
                    type="radio"
                    name="addressChoice"
                    value="new"
                    checked={addressChoice === "new"}
                    onChange={() => setAddressChoice("new")}
                    className="accent-[var(--foreground)]"
                  />
                  <span className="text-sm font-medium">Registrar outro endereço</span>
                </label>
              </div>
            ) : null}

            {/* O servidor recebe só o id; endereço novo vai nos campos abaixo. */}
            {addressChoice !== "new" ? <input type="hidden" name="addressId" value={addressChoice} /> : null}

            <div className={`mt-4 grid grid-cols-2 gap-3 sm:grid-cols-6 ${addressChoice === "new" ? "" : "hidden"}`}>
              <Field
                id="recipientName"
                className="sm:col-span-6"
                label="Destinatário"
                name="recipientName"
                autoComplete="name"
                defaultValue={typed.recipientName ?? defaultName}
                error={err.recipientName}
              />
              <Field
                id="zipCode"
                className="sm:col-span-2"
                label="CEP"
                name="zipCode"
                inputMode="numeric"
                autoComplete="postal-code"
                placeholder="00000-000"
                defaultValue={typed.zipCode}
                error={err.zipCode}
              />
              <Field
                id="street"
                className="sm:col-span-4"
                label="Rua"
                name="street"
                autoComplete="address-line1"
                defaultValue={typed.street}
                error={err.street}
              />
              <Field
                id="number"
                className="sm:col-span-2"
                label="Número"
                name="number"
                defaultValue={typed.number}
                error={err.number}
              />
              <Field
                id="complement"
                className="sm:col-span-4"
                label="Complemento (opcional)"
                name="complement"
                autoComplete="address-line2"
                defaultValue={typed.complement}
              />
              <Field
                id="neighborhood"
                className="sm:col-span-3"
                label="Bairro"
                name="neighborhood"
                defaultValue={typed.neighborhood}
                error={err.neighborhood}
              />
              <Field
                id="city"
                className="sm:col-span-2"
                label="Cidade"
                name="city"
                autoComplete="address-level2"
                defaultValue={typed.city}
                error={err.city}
              />
              <Field
                id="state"
                className="sm:col-span-1"
                label="UF"
                name="state"
                autoComplete="address-level1"
                placeholder="SP"
                maxLength={2}
                defaultValue={typed.state}
                error={err.state}
              />
            </div>
          </section>

          {/* Pagamento */}
          <section className="border border-border-faint bg-background-elevated p-6">
            <h2 className="label text-foreground-muted">02 / Pagamento</h2>
            <p className="mt-1 text-xs text-foreground-muted">
              {stripePublishableKey
                ? "Cartão pelo Stripe em modo de teste; Pix e boleto simulados. Nenhum valor real é cobrado."
                : "Simulado. Nenhum pagamento real é processado."}
            </p>
            <div className="mt-4 grid gap-3 sm:grid-cols-3">
              {methods.map((m) => (
                <label
                  key={m.id}
                  className="flex cursor-pointer items-start gap-2.5 rounded-xl border border-border p-3 transition-colors has-[:checked]:border-foreground"
                >
                  <input
                    type="radio"
                    name="paymentMethod"
                    value={m.id}
                    checked={method === m.id}
                    onChange={() => setMethod(m.id)}
                    className="mt-0.5 accent-[var(--foreground)]"
                  />
                  <span>
                    <span className="block text-sm font-medium">{m.label}</span>
                    <span className="block text-[11px] text-foreground-muted">
                      {m.id === "credit_card" && stripePublishableKey ? "via Stripe · modo de teste" : m.hint}
                    </span>
                  </span>
                </label>
              ))}
            </div>
            {stripeCard ? <StripeCardField ref={cardRef} publishableKey={stripePublishableKey} /> : null}
            {cardError ? (
              <p role="alert" className="mt-2 text-xs text-foreground">
                {cardError}
              </p>
            ) : null}
          </section>

          {simulationEnabled ? (
            <section className="rounded-2xl border border-dashed border-foreground bg-background-elevated p-5">
              <h2 className="label text-foreground-muted">Modo demonstração</h2>
              <p className="mt-1 text-xs text-foreground-muted">
                Escolha o que o gateway simulado responde e veja, na página do pedido, a saga reagir.
              </p>
              <div className="mt-4 grid gap-3 sm:grid-cols-2">
                {simulations.map((s, i) => (
                  <label
                    key={s.id}
                    className="flex cursor-pointer items-start gap-2.5 rounded-xl border border-border p-3 transition-colors has-[:checked]:border-foreground"
                  >
                    <input
                      type="radio"
                      name="simulate"
                      value={s.id}
                      defaultChecked={i === 0}
                      className="mt-0.5 accent-[var(--foreground)]"
                    />
                    <span>
                      <span className="block text-sm font-medium">{s.label}</span>
                      <span className="block text-[11px] text-foreground-muted">{s.hint}</span>
                    </span>
                  </label>
                ))}
              </div>
            </section>
          ) : null}
        </div>

        {/* Resumo */}
        <aside className="lg:sticky lg:top-24 lg:self-start">
          <div className="border border-border-faint bg-background-elevated p-6">
            <h2 className="label text-foreground-muted">Resumo ({lines.reduce((n, l) => n + l.quantity, 0)})</h2>

            <ul className="mt-4 flex flex-col gap-3">
              {lines.map((l) => (
                <li key={l.itemId} className="flex items-center gap-3">
                  <span className="relative h-12 w-12 shrink-0 overflow-hidden rounded-md border border-border bg-background">
                    {l.imageUrl ? (
                      <Image src={l.imageUrl} alt={l.name} fill sizes="48px" className="object-cover" />
                    ) : null}
                    <span className="absolute -right-1.5 -top-1.5 flex h-4.5 min-w-4.5 items-center justify-center rounded-full bg-foreground px-1 font-mono text-[10px] font-bold text-background">
                      {l.quantity}
                    </span>
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="line-clamp-1 text-xs font-medium">{l.name}</span>
                    {l.variantName ? (
                      <span className="block text-[11px] text-foreground-muted">{l.variantName}</span>
                    ) : null}
                    {l.priceChange ? (
                      <span className="block text-[11px]">
                        {l.priceChange.direction === "down" ? "Baixou" : "Subiu"}: era{" "}
                        {formatPriceCents(l.priceChange.fromCents)} cada
                      </span>
                    ) : null}
                  </span>
                  <span className="font-mono text-xs tabular-nums">{formatPriceCents(l.lineTotalCents)}</span>
                </li>
              ))}
            </ul>

            {/* Cupom */}
            <div className="mt-5 border-t border-border pt-4">
              <div className="flex gap-2">
                <input
                  type="text"
                  aria-label="Código de diretiva"
                  aria-describedby="cupom-resposta"
                  value={couponCode}
                  onChange={(e) => setCouponCode(e.target.value.toUpperCase())}
                  placeholder="Código de diretiva (ex.: BEMVINDO10)"
                  className={`${inputClass} font-mono uppercase`}
                />
                <button
                  type="button"
                  onClick={applyCoupon}
                  disabled={couponPending}
                  className="shrink-0 rounded-lg border border-foreground px-3 text-sm font-semibold text-foreground-muted transition-colors hover:bg-background-elevated disabled:opacity-50"
                >
                  {couponPending ? "…" : "Aplicar"}
                </button>
              </div>
              {/* Região viva desde o início: "Aplicar" não move o foco, então a
                  resposta (aplicado, inválido, mínimo) precisa ser anunciada. */}
              <p id="cupom-resposta" role="status" className="text-xs text-foreground">
                {coupon ? <span className="mt-1.5 block">{coupon.message}</span> : null}
              </p>
              {/* Vai o cupom APLICADO (o do resumo), não o que está digitado. */}
              <input type="hidden" name="couponCode" value={appliedCode ?? ""} />
            </div>

            {/* Totais */}
            <dl className="mt-4 flex flex-col gap-2 border-t border-border pt-4 text-sm">
              <Row label="Subtotal" value={formatPriceCents(subtotalCents)} />
              {discount > 0 ? <Row label="Desconto" value={`- ${formatPriceCents(discount)}`} accent="deal" /> : null}
              <Row
                label="Frete"
                value={shipping === 0 ? "Sem custo" : formatPriceCents(shipping)}
                accent={shipping === 0 ? "deal" : undefined}
              />
              <div className="mt-1 flex items-baseline justify-between border-t border-border pt-3">
                <dt className="text-base font-semibold">Total</dt>
                <dd className="font-mono text-xl font-bold text-accent tabular-nums">{formatPriceCents(total)}</dd>
              </div>
            </dl>

            {/* Só para o servidor comparar com o total dele (nunca é cobrado). */}
            <input type="hidden" name="expectedTotalCents" value={total} />
            <button
              type="submit"
              disabled={pending || tokenizing || couponPending}
              className={`mt-5 w-full ${buttonPrimary}`}
            >
              {pending || tokenizing ? "Processando…" : "Confirmar aquisição"}
            </button>
            <p className="mt-2 text-center text-[11px] text-foreground-muted">
              Ao confirmar, a aquisição é registrada. Os termos são fictícios.
            </p>
          </div>
        </aside>
      </div>
    </form>
  );
}

function Row({ label, value, accent }: { label: string; value: string; accent?: "deal" | undefined }) {
  return (
    <div className="flex justify-between">
      <dt className="text-foreground-muted">{label}</dt>
      <dd className={`font-mono tabular-nums ${accent === "deal" ? "font-semibold text-foreground" : ""}`}>{value}</dd>
    </div>
  );
}
