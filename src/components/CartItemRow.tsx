"use client";

import Image from "next/image";
import Link from "next/link";
import { useTransition } from "react";
import type { CartLine } from "@/lib/data/cart";
import { removeCartItem, updateCartItemQuantity } from "@/lib/actions/cart";
import { MAX_PER_ITEM } from "@/lib/domain/catalog-rules";
import { formatPriceCents } from "@/lib/format";

export function CartItemRow({ line }: { line: CartLine }) {
  const [isPending, startTransition] = useTransition();

  function setQuantity(next: number) {
    startTransition(async () => {
      await updateCartItemQuantity(line.itemId, next);
    });
  }

  function remove() {
    startTransition(async () => {
      await removeCartItem(line.itemId);
    });
  }

  const atMax = !line.available || line.quantity >= Math.min(line.stock, MAX_PER_ITEM);

  return (
    <li className={`flex gap-4 py-5 transition-opacity ${isPending ? "opacity-50" : ""}`}>
      {line.available ? (
        <Link href={`/produto/${line.slug}`} aria-label={line.name} className={THUMB}>
          <Thumb line={line} />
        </Link>
      ) : (
        <div className={`${THUMB} opacity-60`}>
          <Thumb line={line} />
        </div>
      )}

      <div className="flex min-w-0 flex-1 flex-col">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            {line.available ? (
              <Link href={`/produto/${line.slug}`} className="line-clamp-2 text-sm font-medium hover:text-accent">
                {line.name}
              </Link>
            ) : (
              // A página do produto fora de venda não abre mais: sem link.
              <span className="line-clamp-2 text-sm font-medium text-foreground-muted">{line.name}</span>
            )}
            {line.variantName ? <p className="mt-0.5 text-xs text-foreground-muted">{line.variantName}</p> : null}
            {line.available ? null : <p className="mt-1 text-xs font-semibold">Saiu de venda — não entra na compra.</p>}
            {line.priceChange ? (
              <p className="mt-1 text-xs">
                {line.priceChange.direction === "down" ? "Baixou" : "Subiu"} desde que entrou no carrinho: era{" "}
                <span className="font-mono">{formatPriceCents(line.priceChange.fromCents)}</span>, agora{" "}
                <span className="font-mono">{formatPriceCents(line.unitPriceCents)}</span>.
              </p>
            ) : null}
          </div>
          <button
            type="button"
            onClick={remove}
            disabled={isPending}
            className="shrink-0 text-xs text-foreground-muted transition-colors hover:text-foreground disabled:opacity-40"
          >
            Remover
          </button>
        </div>

        <div className="mt-auto flex items-end justify-between gap-3 pt-3">
          <div className="flex items-center rounded-md border border-border">
            <button
              type="button"
              onClick={() => setQuantity(line.quantity - 1)}
              disabled={isPending}
              className="flex h-8 w-8 items-center justify-center text-foreground-muted transition-colors hover:text-foreground disabled:opacity-40"
              aria-label="Diminuir quantidade"
            >
              −
            </button>
            <span className="w-8 text-center text-sm tabular-nums">{line.quantity}</span>
            <button
              type="button"
              onClick={() => setQuantity(line.quantity + 1)}
              disabled={isPending || atMax}
              className="flex h-8 w-8 items-center justify-center text-foreground-muted transition-colors hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40"
              aria-label="Aumentar quantidade"
            >
              +
            </button>
          </div>

          <div className="text-right">
            <span className="font-mono text-sm font-semibold">{formatPriceCents(line.lineTotalCents)}</span>
            {line.quantity > 1 ? (
              <span className="block text-fine text-foreground-muted">
                {formatPriceCents(line.unitPriceCents)} cada
              </span>
            ) : null}
          </div>
        </div>
      </div>
    </li>
  );
}

const THUMB = "relative aspect-square h-20 w-20 shrink-0 overflow-hidden rounded-md border border-border bg-background";

function Thumb({ line }: { line: CartLine }) {
  return line.imageUrl ? (
    <Image src={line.imageUrl} alt={line.imageAlt ?? line.name} fill sizes="80px" className="object-cover" />
  ) : null;
}
