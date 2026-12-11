/**
 * Nota de avaliação. A marca não usa ícone decorativo: cinco quadrados (cheio =
 * ponto atingido) e o número em mono.
 *
 * Para o leitor de tela é uma imagem com nome (`role="img"`): `aria-label` numa
 * div genérica não é lido de forma confiável. O nome diz tudo o que a tela
 * mostra — nota e quantidade de avaliações.
 */
export function StarRating({ rating, count, size = "sm" }: { rating: number; count?: number; size?: "sm" | "md" }) {
  const full = Math.round(rating);
  const dim = size === "sm" ? "h-2 w-2" : "h-2.5 w-2.5";
  const score = rating.toFixed(1).replace(".", ",");
  const label =
    typeof count === "number"
      ? `Nota ${score} de 5, ${count} ${count === 1 ? "avaliação" : "avaliações"}`
      : `Nota ${score} de 5`;

  return (
    <div role="img" aria-label={label} className="flex items-center gap-2">
      <div className="flex gap-1" aria-hidden="true">
        {Array.from({ length: 5 }).map((_, i) => (
          <span key={i} className={`${dim} border border-foreground ${i < full ? "bg-foreground" : ""}`} />
        ))}
      </div>
      <span className="font-mono text-xs text-foreground-muted">
        {rating.toFixed(1)}
        {typeof count === "number" ? ` / ${String(count).padStart(2, "0")}` : ""}
      </span>
    </div>
  );
}
