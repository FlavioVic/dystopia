"use client";

import { useActionState } from "react";
import { Field, FormAlert, buttonPrimary } from "@/components/Kit";
import { verifyLoginCode, type MfaLoginState } from "@/lib/actions/auth";
import { RETURN_PARAM } from "@/lib/return-path";

/**
 * Segunda etapa do login: o mesmo campo aceita os 6 dígitos ou um código de
 * recuperação. `returnTo` é a página de origem, que a etapa da senha trouxe.
 */
export function MfaLoginForm({ returnTo = null }: { returnTo?: string | null }) {
  const [state, formAction, pending] = useActionState<MfaLoginState, FormData>(verifyLoginCode, undefined);

  return (
    <form action={formAction} className="mt-7 flex flex-col gap-4">
      {returnTo ? <input type="hidden" name={RETURN_PARAM} value={returnTo} /> : null}
      {state?.message ? <FormAlert>{state.message}</FormAlert> : null}
      <Field
        id="mfa-code"
        label="Código do autenticador"
        name="code"
        type="text"
        inputMode="numeric"
        autoComplete="one-time-code"
        autoFocus
        required
        maxLength={24}
        controlClassName="font-mono tracking-[0.2em]"
        placeholder="000000"
        hint="Sem o celular? Digite um dos códigos de recuperação (formato XXXX-XXXX-XXXX-XXXX)."
      />
      <button type="submit" disabled={pending} className={`mt-2 w-full ${buttonPrimary}`}>
        {pending ? "Verificando…" : "Confirmar"}
      </button>
    </form>
  );
}
