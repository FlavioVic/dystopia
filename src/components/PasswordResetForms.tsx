"use client";

import Link from "next/link";
import { useActionState, useRef } from "react";
import { Field, FormAlert, buttonPrimary } from "@/components/Kit";
import { useFocusFirstError } from "@/components/useFocusFirstError";
import {
  requestPasswordReset,
  resetPasswordWithLink,
  type ForgotPasswordState,
  type ResetPasswordState,
} from "@/lib/actions/password-reset";

/** Pede o link. Depois de enviar, a resposta é a mesma para qualquer e-mail. */
export function ForgotPasswordForm() {
  const [state, formAction, pending] = useActionState<ForgotPasswordState, FormData>(requestPasswordReset, undefined);
  const formRef = useRef<HTMLFormElement>(null);
  useFocusFirstError(formRef, state);

  if (state?.sent) {
    return (
      <div
        role="status"
        className="mt-7 flex flex-col gap-3 border border-foreground px-4 py-4 text-sm text-foreground"
      >
        <p>
          Se existir uma conta com esse e-mail, enviamos um link para escolher uma senha nova. Ele vale 30 minutos e
          funciona uma vez só.
        </p>
        <p className="text-foreground-muted">Não chegou em alguns minutos? Confira o spam ou peça de novo.</p>
      </div>
    );
  }

  return (
    <form ref={formRef} action={formAction} className="mt-7 flex flex-col gap-4" noValidate>
      {state?.message ? <FormAlert>{state.message}</FormAlert> : null}
      <Field
        id="email"
        label="E-mail"
        name="email"
        type="email"
        autoComplete="email"
        defaultValue={state?.values?.email ?? ""}
        placeholder="voce@exemplo.com"
        error={state?.errors?.email}
      />
      <button type="submit" disabled={pending} className={`mt-2 w-full ${buttonPrimary}`}>
        {pending ? "Enviando…" : "Enviar link"}
      </button>
    </form>
  );
}

/** Senha nova pelo link. O token vai escondido no formulário (não na URL do POST). */
export function ResetPasswordForm({ token }: { token: string }) {
  const [state, formAction, pending] = useActionState<ResetPasswordState, FormData>(resetPasswordWithLink, undefined);
  const formRef = useRef<HTMLFormElement>(null);
  useFocusFirstError(formRef, state);

  return (
    <form ref={formRef} action={formAction} className="mt-7 flex flex-col gap-4" noValidate>
      {state?.message ? (
        <FormAlert>
          {state.message}{" "}
          <Link href="/entrar/esqueci" className="underline underline-offset-4">
            Pedir outro link
          </Link>
        </FormAlert>
      ) : null}
      <input type="hidden" name="token" value={token} />
      <Field
        id="password"
        label="Senha nova"
        name="password"
        type="password"
        autoComplete="new-password"
        placeholder="Mín. 8 caracteres"
        error={state?.errors?.password}
      />
      <Field
        id="confirm"
        label="Repita a senha nova"
        name="confirm"
        type="password"
        autoComplete="new-password"
        error={state?.errors?.confirm}
      />
      <button type="submit" disabled={pending} className={`mt-2 w-full ${buttonPrimary}`}>
        {pending ? "Salvando…" : "Salvar senha nova"}
      </button>
    </form>
  );
}
