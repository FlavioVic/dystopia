import Link from "next/link";
import { formatPriceCents } from "@/lib/format";

/** O cupom que a faixa anuncia, quando está em vigor (o seed cria; o painel pode pausar). */
export const PROMO_COUPON_CODE = "BEMVINDO10";

type PromoCoupon = {
  code: string;
  discountType: "percentage" | "fixed";
  discountValue: number;
  minOrderCents: number;
};

/** "10% acima de R$ 50,00" — o que o cupom dá, nas regras dele, sem prometer mais. */
function couponTerms(coupon: PromoCoupon): string {
  const value =
    coupon.discountType === "percentage" ? `${coupon.discountValue}%` : formatPriceCents(coupon.discountValue);
  return coupon.minOrderCents > 0 ? `${value} acima de ${formatPriceCents(coupon.minOrderCents)}` : value;
}

/**
 * Faixa de diretiva no topo: o vermelho de ação, com o chamado principal. O
 * cupom só aparece se existir e estiver em vigor (a página lê pela camada de
 * dados): código fixo no texto continuaria anunciado depois de o admin pausar,
 * vencer ou esgotar o cupom — e o checkout o recusaria.
 */
export function PromoBar({ coupon }: { coupon: PromoCoupon | null }) {
  return (
    <aside aria-label="Aviso da loja" className="bg-primary text-primary-foreground">
      <div className="label mx-auto flex max-w-site items-center justify-center gap-x-4 gap-y-1 px-4 py-2 text-center">
        <span className="hidden sm:inline">Diretiva 01 / Orçamento sem custo para todo serviço</span>
        <span className="sm:hidden">Orçamento sem custo</span>
        <span aria-hidden="true" className="opacity-60">
          /
        </span>
        <Link href="/servicos#orcamento" className="underline underline-offset-4 hover:opacity-80">
          Solicitar agora
        </Link>
        {coupon ? (
          <>
            <span aria-hidden="true" className="hidden opacity-60 md:inline">
              /
            </span>
            <span className="hidden md:inline">
              Loja: cupom {coupon.code}, {couponTerms(coupon)}
            </span>
          </>
        ) : null}
      </div>
    </aside>
  );
}
