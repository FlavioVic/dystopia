"use client";

import { useState, useTransition } from "react";
import { resumeSaga, retryCompensation } from "@/lib/actions/admin";

/**
 * Retoma uma saga parada — usar depois de corrigir a causa. `halted` (parou
 * depois do pagamento) segue em frente; `failed` (a compensação travou) tenta
 * desfazer de novo.
 */
export function SagaResumeButton({ sagaId, mode = "resume" }: { sagaId: string; mode?: "resume" | "compensate" }) {
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);

  const run = () =>
    startTransition(async () => {
      const result = mode === "compensate" ? await retryCompensation(sagaId) : await resumeSaga(sagaId);
      setError(result.ok ? null : (result.error ?? "Erro."));
    });

  return (
    <span className="inline-flex flex-wrap items-center gap-2">
      <button
        type="button"
        onClick={run}
        disabled={pending}
        className="rounded-lg bg-primary px-3.5 py-2 text-xs font-semibold text-primary-foreground disabled:opacity-50"
      >
        {pending ? "…" : mode === "compensate" ? "Desfazer de novo" : "Retomar"}
      </button>
      {error ? <span className="text-[11px] text-foreground">{error}</span> : null}
    </span>
  );
}
