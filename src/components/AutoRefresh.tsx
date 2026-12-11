"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { buttonCompact } from "@/components/Kit";

/**
 * Recarrega os dados do Server Component em intervalos — usado enquanto a
 * saga do pedido está em andamento (o worker pode terminar a qualquer
 * momento). Para sozinho depois de `maxTicks` para não ficar girando para
 * sempre numa aba esquecida aberta.
 *
 * O aviso de "atualiza sozinha" mora aqui, junto do relógio: quando ele para,
 * o texto diz que parou (numa região `role="status"`, anunciada) e oferece
 * atualizar à mão, que abre outra janela de `maxTicks`.
 */
export function AutoRefresh({ intervalMs = 3_000, maxTicks = 20 }: { intervalMs?: number; maxTicks?: number }) {
  const router = useRouter();
  const [stopped, setStopped] = useState(false);
  // Cada rodada é uma janela de `maxTicks` atualizações; "Atualizar agora" abre a próxima.
  const [round, setRound] = useState(0);

  useEffect(() => {
    let ticks = 0;
    const timer = setInterval(() => {
      ticks += 1;
      if (ticks > maxTicks) {
        clearInterval(timer);
        setStopped(true);
        return;
      }
      router.refresh();
    }, intervalMs);

    return () => clearInterval(timer);
  }, [intervalMs, maxTicks, router, round]);

  function resume() {
    setStopped(false);
    setRound((n) => n + 1);
    router.refresh();
  }

  return (
    <div className="mt-3 flex flex-wrap items-center gap-3">
      <p role="status" className="text-sm text-foreground-muted">
        {stopped
          ? "A atualização automática parou. O pedido segue em verificação."
          : "Esta página se atualiza sozinha."}
      </p>
      {stopped ? (
        <button type="button" onClick={resume} className={buttonCompact}>
          Atualizar agora
        </button>
      ) : null}
    </div>
  );
}
