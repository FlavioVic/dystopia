"use client";

import { useState } from "react";

/**
 * Faixa contínua. O conteúdo vai duas vezes para a animação fechar o laço em
 * -50%; a segunda cópia é escondida de leitor de tela.
 *
 * Movimento automático com mais de 5 s ao lado de outro conteúdo precisa de um
 * jeito de parar (WCAG 2.2.2): o botão "Pausar" fica na própria faixa, e ela
 * também para com o ponteiro em cima ou o foco dentro (o próprio botão). Com
 * `prefers-reduced-motion` a faixa já nasce parada, então o botão some.
 */
export function Marquee({ items }: { items: string[] }) {
  const [paused, setPaused] = useState(false);
  const row = (hidden: boolean) => (
    <ul aria-hidden={hidden || undefined} className="flex shrink-0 items-center">
      {items.map((item) => (
        <li key={item} className="display-4 flex items-center gap-8 whitespace-nowrap pr-8 text-[13px] text-foreground">
          {item}
          <span aria-hidden="true" className="h-2 w-2 bg-primary" />
        </li>
      ))}
    </ul>
  );
  return (
    <div
      data-paused={paused || undefined}
      className="marquee relative overflow-hidden border-y border-border bg-background-elevated py-5"
    >
      <div className="marquee-track">
        {row(false)}
        {row(true)}
      </div>
      <button
        type="button"
        aria-pressed={paused}
        onClick={() => setPaused((value) => !value)}
        className="label absolute inset-y-0 right-0 flex items-center border-l border-border bg-background-elevated px-4 text-foreground-muted transition-colors hover:text-foreground motion-reduce:hidden"
      >
        {paused ? "Retomar" : "Pausar"}
        <span className="sr-only"> faixa</span>
      </button>
    </div>
  );
}
