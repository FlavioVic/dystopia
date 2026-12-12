"use client";

import { useActionState, useRef, useState } from "react";
import { Field, FormAlert } from "@/components/Kit";
import { useFocusFirstError } from "@/components/useFocusFirstError";
import { deleteMyAccount, type DeleteAccountState } from "@/lib/actions/account";

/** Fechado por padrão: abrir, ler o que some e confirmar com a senha. */
export function DeleteAccountForm() {
  const [open, setOpen] = useState(false);
  const [state, formAction, pending] = useActionState<DeleteAccountState, FormData>(deleteMyAccount, undefined);
  const formRef = useRef<HTMLFormElement>(null);
  useFocusFirstError(formRef, state);

  if (!open) {
    return (
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="label min-h-6 text-foreground-muted underline underline-offset-4 hover:text-foreground"
      >
        Excluir minha conta
      </button>
    );
  }

  return (
    <form ref={formRef} action={formAction} className="flex flex-col gap-4 border border-signal p-5">
      <p className="text-sm leading-relaxed text-foreground">
        Apaga de vez a conta, os endereços, os pedidos, as avaliações, os favoritos, os pedidos de orçamento e os
        e-mails enviados para você. Não dá para desfazer.
      </p>
      {state?.message ? <FormAlert>{state.message}</FormAlert> : null}
      <Field
        id="excluir-senha"
        label="Confirme com sua senha"
        name="password"
        type="password"
        required
        autoComplete="current-password"
        error={state?.errors?.password}
      />
      <div className="flex flex-wrap gap-3">
        <button
          type="submit"
          disabled={pending}
          className="label inline-flex items-center justify-center bg-signal px-5 py-3 text-on-signal disabled:opacity-50"
        >
          {pending ? "Excluindo…" : "Excluir conta"}
        </button>
        <button
          type="button"
          onClick={() => setOpen(false)}
          className="label inline-flex items-center justify-center border border-border px-5 py-3 text-foreground"
        >
          Cancelar
        </button>
      </div>
    </form>
  );
}
