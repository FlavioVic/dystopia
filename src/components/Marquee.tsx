/**
 * Faixa contínua. O conteúdo vai duas vezes para a animação fechar o laço em
 * -50%; a segunda cópia é escondida de leitor de tela.
 *
 * Movimento automático com mais de 5 s ao lado de outro conteúdo precisa de um
 * jeito de parar (WCAG 2.2.2). Sem botão na faixa: ela mesma para com o
 * ponteiro em cima ou com o foco nela. Ela entra no Tab, e no celular o toque
 * também dá o foco. Com `prefers-reduced-motion` ela já nasce parada.
 */
export function Marquee({ items, label }: { items: string[]; label: string }) {
  const row = (hidden: boolean) => (
    <ul aria-hidden={hidden || undefined} className="flex shrink-0 items-center">
      {items.map((item) => (
        <li
          key={item}
          className="display-4 display-4--compact flex items-center gap-8 whitespace-nowrap pr-8 text-foreground"
        >
          {item}
          <span aria-hidden="true" className="h-2 w-2 bg-primary" />
        </li>
      ))}
    </ul>
  );
  return (
    <section
      tabIndex={0}
      aria-label={label}
      className="marquee relative overflow-hidden border-y border-border bg-background-elevated py-5"
    >
      <div className="marquee-track">
        {row(false)}
        {row(true)}
      </div>
    </section>
  );
}
