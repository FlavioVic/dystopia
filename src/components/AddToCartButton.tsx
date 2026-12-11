"use client";

import { useState, useTransition } from "react";
import { addToCart } from "@/lib/actions/cart";

/**
 * "Adicionar ao carrinho" do card. A loja pode recusar (esgotou entre a
 * listagem e o clique, teto por item, limite de tentativas): o motivo aparece
 * embaixo do botão, numa região `role="status"` que existe desde o início —
 * leitor de tela só anuncia mudança em região que já estava na página. Vazia,
 * ela não ocupa altura.
 */
export function AddToCartButton({
  productId,
  variantId = null,
  disabled = false,
  className = "",
}: {
  productId: string;
  variantId?: string | null;
  disabled?: boolean;
  className?: string;
}) {
  const [pending, startTransition] = useTransition();
  const [added, setAdded] = useState(false);
  const [error, setError] = useState<string | null>(null);

  return (
    <>
      <button
        type="button"
        disabled={disabled || pending}
        onClick={() =>
          startTransition(async () => {
            setError(null);
            const res = await addToCart({ productId, variantId, quantity: 1 });
            if (res.ok) {
              setAdded(true);
              setTimeout(() => setAdded(false), 1600);
            } else {
              setError(res.error ?? "A operação foi recusada.");
            }
          })
        }
        className={`label flex w-full items-center justify-center px-4 py-3 disabled:cursor-not-allowed ${
          added
            ? "border border-foreground text-foreground"
            : "bg-primary text-primary-foreground hover:bg-primary-hover disabled:bg-background-elevated disabled:text-foreground-muted"
        } ${className}`}
      >
        {added
          ? "Registrado no carrinho"
          : disabled
            ? "Sem estoque"
            : pending
              ? "Registrando…"
              : "Adicionar ao carrinho"}
      </button>
      <p role="status" className="text-xs text-foreground">
        {error ? (
          <span className="mt-2 flex items-start gap-2">
            <span aria-hidden="true" className="mt-1 h-2 w-2 shrink-0 bg-signal" />
            {error}
          </span>
        ) : null}
      </p>
    </>
  );
}
