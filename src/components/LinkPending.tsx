"use client";

import { useLinkStatus } from "next/link";

/**
 * Aviso de carregamento de UM link: filete vermelho no topo da tela enquanto a
 * navegação dele não termina. Vai dentro dos `<Link prefetch={false}>` (cards,
 * categorias, rodapé), que deixaram de pré-carregar para não renderizar dezenas
 * de rotas no servidor — sem aviso, o clique ficava mudo até a página nova
 * chegar.
 *
 * Só CSS (`.link-pending` em globals.css): nada de script inline para a CSP. A
 * barra aparece com um atraso curto (navegação rápida não pisca) e, com
 * `prefers-reduced-motion`, fica parada em vez de crescer. Decorativa para o
 * leitor de tela, que já anuncia a página nova.
 */
export function LinkPending() {
  const { pending } = useLinkStatus();
  return pending ? <span aria-hidden="true" className="link-pending" /> : null;
}
