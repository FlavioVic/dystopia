"use client";

import { useState, useTransition } from "react";
import { refundOrder } from "@/lib/actions/admin";

/**
 * Estorna o pedido de verdade (a saga de estorno devolve o dinheiro em
 * pagamentos). Pede confirmação no segundo clique: estorno não se desfaz. O
 * clique duplo e dois admins ao mesmo tempo são do servidor — um estorno por
 * pedido, sempre.
 */
export function RefundButton({ orderNumber, label = "Estornar" }: { orderNumber: string; label?: string }) {
  const [pending, startTransition] = useTransition();
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const run = () => {
    if (!confirming) {
      setConfirming(true);
      setError(null);
      return;
    }
    startTransition(async () => {
      const result = await refundOrder(orderNumber);
      setConfirming(false);
      setError(result.ok ? null : (result.error ?? "Erro."));
    });
  };

  return (
    <span className="inline-flex flex-wrap items-center gap-2">
      <button
        type="button"
        onClick={run}
        disabled={pending}
        className="rounded-lg bg-primary px-3.5 py-2 text-xs font-semibold text-primary-foreground disabled:opacity-50"
      >
        {pending ? "…" : confirming ? `Confirmar: ${label.toLowerCase()}` : label}
      </button>
      {confirming && !pending ? (
        <button
          type="button"
          onClick={() => setConfirming(false)}
          className="text-xs text-foreground-muted hover:text-foreground"
        >
          Voltar
        </button>
      ) : null}
      {error ? <span className="text-[11px] text-foreground">{error}</span> : null}
    </span>
  );
}
