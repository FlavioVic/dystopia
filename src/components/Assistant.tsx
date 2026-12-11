"use client";

import dynamic from "next/dynamic";
import { useEffect, useRef, useState } from "react";

/** O painel vem sob demanda: baixar o pedaço já no passar do mouse/foco deixa o clique instantâneo. */
const loadPanel = () => import("@/components/AssistantPanel").then((mod) => mod.AssistantPanel);

const AssistantPanel = dynamic(loadPanel, {
  ssr: false,
  // Enquanto o pedaço chega (rede lenta), o canto diz que está abrindo.
  loading: () => (
    <p
      role="status"
      className="label fixed bottom-4 right-4 z-40 border border-border bg-background-elevated px-4 py-3 text-foreground-muted"
    >
      Abrindo o assistente…
    </p>
  ),
});

/**
 * Assistente da loja: botão fixo no canto e painel de conversa. Mora no
 * layout, então a conversa continua quando a pessoa segue um link da resposta.
 *
 * Este componente vai no bundle de TODA página, então é só o botão e o estado
 * aberto/fechado; o painel (`AssistantPanel`) é carregado quando abre.
 */
export function Assistant() {
  const [open, setOpen] = useState(false);
  const toggleRef = useRef<HTMLButtonElement>(null);

  // Fechou: foco de volta no botão — que só existe de novo depois desta
  // renderização, por isso é efeito e não parte do `onClose`.
  const wasOpen = useRef(false);
  useEffect(() => {
    if (!open && wasOpen.current) toggleRef.current?.focus();
    wasOpen.current = open;
  }, [open]);

  return (
    <>
      {!open && (
        <button
          ref={toggleRef}
          type="button"
          onClick={() => setOpen(true)}
          onPointerEnter={() => void loadPanel()}
          onFocus={() => void loadPanel()}
          aria-expanded={false}
          aria-controls="assistente"
          className="label fixed bottom-4 right-4 z-40 flex items-center gap-2 border border-foreground bg-background px-4 py-3 text-foreground transition-colors duration-150 hover:bg-foreground hover:text-background"
        >
          <span aria-hidden="true" className="h-2 w-2 bg-signal" />
          Assistente
        </button>
      )}

      {open && <AssistantPanel onClose={() => setOpen(false)} />}
    </>
  );
}
