"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useActionState, useRef, useState, useTransition } from "react";
import { Field, FieldError, TextAreaField, fieldErrorId } from "@/components/Kit";
import { useFocusFirstError } from "@/components/useFocusFirstError";
import { deleteOwnReview, submitReview, type ReviewState } from "@/lib/actions/reviews";
import { withReturnPath } from "@/lib/return-path";
import { MAX_COMMENT_LENGTH, MAX_TITLE_LENGTH } from "@/lib/validation/review";

export type OwnReview = {
  rating: number;
  title: string | null;
  comment: string | null;
};

/**
 * Formulário de avaliação. Quem já avaliou vê a própria nota carregada —
 * enviar de novo edita (é o mesmo `upsert` do serviço), e dá para excluir.
 */
export function ReviewForm({
  productId,
  isLoggedIn,
  demoAccount = false,
  own,
}: {
  productId: string;
  isLoggedIn: boolean;
  /** Conta demo: não avalia (a action recusa; aqui só explica o porquê). */
  demoAccount?: boolean;
  own?: OwnReview | null;
}) {
  const [state, formAction, pending] = useActionState<ReviewState, FormData>(submitReview, undefined);
  const formRef = useRef<HTMLFormElement>(null);
  useFocusFirstError(formRef, state);
  // Quem entra para avaliar volta para este produto, não para a conta.
  const here = usePathname();
  const [rating, setRating] = useState(own?.rating ?? 0);
  // Prévia ao passar o mouse: mostra a nota que o clique vai dar.
  const [hovered, setHovered] = useState(0);
  const shown = hovered || rating;
  const [removing, startRemoving] = useTransition();
  const [removeError, setRemoveError] = useState<string | null>(null);
  const ratingError = state?.errors?.rating;
  // Recusa devolve o texto digitado: o React limpa o formulário depois da action.
  const typed = state?.values ?? {};

  if (!isLoggedIn) {
    return (
      <div className="rounded-xl border border-border bg-background-elevated p-4 text-sm">
        <p className="text-foreground-muted">
          <Link href={withReturnPath("/entrar", here)} className="font-semibold text-accent hover:underline">
            Entre na sua conta
          </Link>{" "}
          para avaliar este produto.
        </p>
      </div>
    );
  }

  if (demoAccount) {
    return (
      <div className="rounded-xl border border-border bg-background-elevated p-4 text-sm">
        <p className="text-foreground-muted">
          A conta de demonstração não publica avaliações: o texto sairia em nome de todos os visitantes.{" "}
          <Link href="/cadastro" className="font-semibold text-accent hover:underline">
            Crie sua conta
          </Link>{" "}
          para avaliar.
        </p>
      </div>
    );
  }

  return (
    <form
      ref={formRef}
      action={formAction}
      className="flex flex-col gap-3 rounded-xl border border-border bg-background-elevated p-4"
    >
      <input type="hidden" name="productId" value={productId} />
      <input type="hidden" name="rating" value={rating} />

      <div className="flex flex-wrap items-center justify-between gap-2">
        <span id="avaliacao-nota" className="label text-foreground-muted">
          {own ? "Sua avaliação" : "Avaliar este produto"}
        </span>
        <span className="flex items-center gap-3">
          {/* Vermelho (primary) só a partir de 24px, regra do design system: as estrelas têm 24px. */}
          <span
            role="group"
            aria-labelledby="avaliacao-nota"
            aria-describedby={ratingError ? fieldErrorId("avaliacao-estrelas") : undefined}
            className="flex items-center gap-0.5"
            onMouseLeave={() => setHovered(0)}
          >
            {[1, 2, 3, 4, 5].map((value) => (
              <button
                key={value}
                type="button"
                aria-label={`${value} estrela${value > 1 ? "s" : ""}`}
                aria-pressed={rating === value}
                // Sem nota escolhida, o foco do erro cai na primeira estrela (ver useFocusFirstError).
                data-invalid={value === 1 && ratingError ? true : undefined}
                onClick={() => setRating(value)}
                onMouseEnter={() => setHovered(value)}
                onFocus={() => setHovered(value)}
                onBlur={() => setHovered(0)}
                className={`text-2xl leading-none transition-colors ${value <= shown ? "text-primary" : "text-border-hover"}`}
              >
                ★
              </button>
            ))}
          </span>
          <span className="label min-w-[5.5rem] text-foreground" aria-live="polite">
            {shown ? `${shown} de 5` : "Escolha a nota"}
          </span>
        </span>
      </div>

      <FieldError id={fieldErrorId("avaliacao-estrelas")} message={ratingError} />

      {/* Rótulo de verdade: placeholder some ao digitar e não é nome acessível confiável. */}
      <Field
        id="avaliacao-titulo"
        label="Título (opcional)"
        name="title"
        defaultValue={typed.title ?? own?.title ?? ""}
        maxLength={MAX_TITLE_LENGTH}
        error={state?.errors?.title}
      />
      <TextAreaField
        id="avaliacao-comentario"
        label="Comentário (opcional)"
        name="comment"
        defaultValue={typed.comment ?? own?.comment ?? ""}
        rows={3}
        maxLength={MAX_COMMENT_LENGTH}
        placeholder="Conta como foi a experiência com o produto"
        error={state?.errors?.comment}
      />

      <div className="flex flex-wrap items-center gap-3">
        <button
          type="submit"
          disabled={pending}
          className="rounded-lg bg-primary px-4 py-2 label text-primary-foreground disabled:opacity-50"
        >
          {pending ? "Enviando…" : own ? "Atualizar avaliação" : "Publicar avaliação"}
        </button>

        {own ? (
          <button
            type="button"
            disabled={removing}
            onClick={() =>
              startRemoving(async () => {
                const result = await deleteOwnReview(productId);
                setRemoveError(result.ok ? null : (result.error ?? "Erro."));
              })
            }
            className="text-xs font-medium text-foreground-muted hover:text-foreground disabled:opacity-50"
          >
            {removing ? "Excluindo…" : "Excluir"}
          </button>
        ) : null}

        {/* Região viva desde o início: publicado, recusado ou erro ao excluir é anunciado. */}
        <p role="status" className="text-xs text-foreground">
          {removeError ?? state?.message ?? null}
        </p>
      </div>
    </form>
  );
}
