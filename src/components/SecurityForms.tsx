"use client";

import { useActionState, useRef } from "react";
import {
  Field,
  FormAlert,
  buttonSecondary,
  fieldA11y,
  fieldErrorId,
  fieldHintId,
  fieldLabelClass,
  inputClass,
} from "@/components/Kit";
import { RecoveryCodes } from "@/components/RecoveryCodes";
import { useFocusFirstError } from "@/components/useFocusFirstError";
import {
  changeAccountPassword,
  newRecoveryCodes,
  replaceAuthenticator,
  signOutOtherDevices,
  type ChangePasswordState,
  type RecoveryCodesState,
  type ReplaceAuthenticatorState,
  type SessionsState,
} from "@/lib/actions/security";

/** Trocar a senha estando logado: a atual e a nova duas vezes. Os outros aparelhos saem. */
export function ChangePasswordForm() {
  const [state, formAction, pending] = useActionState<ChangePasswordState, FormData>(changeAccountPassword, undefined);
  const formRef = useRef<HTMLFormElement>(null);
  useFocusFirstError(formRef, state);
  // `key` muda a cada troca feita: o formulário volta vazio (senha não fica no campo).
  return (
    <form key={state?.done} ref={formRef} action={formAction} className="flex flex-col gap-4" noValidate>
      {state?.done ? (
        <p role="status" className="text-sm text-foreground">
          {state.done}
        </p>
      ) : null}
      {state?.message ? <FormAlert>{state.message}</FormAlert> : null}
      <Field
        id="current-password"
        label="Senha atual"
        name="current"
        type="password"
        autoComplete="current-password"
        error={state?.errors?.current}
      />
      <Field
        id="new-password"
        label="Senha nova"
        name="password"
        type="password"
        autoComplete="new-password"
        placeholder="Mín. 8 caracteres"
        error={state?.errors?.password}
      />
      <Field
        id="confirm-password"
        label="Repita a senha nova"
        name="confirm"
        type="password"
        autoComplete="new-password"
        error={state?.errors?.confirm}
      />
      <button type="submit" disabled={pending} className={`self-start ${buttonSecondary}`}>
        {pending ? "Trocando…" : "Trocar a senha"}
      </button>
    </form>
  );
}

export function SignOutOthersForm() {
  const [state, formAction, pending] = useActionState<SessionsState, FormData>(signOutOtherDevices, undefined);
  return (
    <form action={formAction} className="flex flex-col items-start gap-3">
      {state?.message ? (
        <p role="status" className="text-sm text-foreground">
          {state.message}
        </p>
      ) : null}
      <button type="submit" disabled={pending} className={buttonSecondary}>
        {pending ? "Encerrando…" : "Sair dos outros aparelhos"}
      </button>
    </form>
  );
}

/*
 * Os dois formulários do autenticador têm um campo só, e toda recusa da action
 * é sobre o código enviado (errado, já usado, tentativas demais) e chega como
 * `message`. O alerta continua no topo e é também o erro do campo: leva o id
 * de erro dele, e o `fieldA11y` do controle aponta para lá. A linha de baixo
 * (o que acontece ao confirmar) é a dica do campo.
 */

/** Códigos novos de recuperação: pede o código do autenticador (não um de recuperação). */
export function NewRecoveryCodesForm() {
  const [state, formAction, pending] = useActionState<RecoveryCodesState, FormData>(newRecoveryCodes, undefined);
  const formRef = useRef<HTMLFormElement>(null);
  useFocusFirstError(formRef, state);
  if (state?.recoveryCodes) return <RecoveryCodes codes={state.recoveryCodes} />;
  const id = "recovery-code-totp";
  return (
    <form ref={formRef} action={formAction} className="flex flex-col gap-3">
      {state?.message ? <FormAlert id={fieldErrorId(id)}>{state.message}</FormAlert> : null}
      <label htmlFor={id} className={fieldLabelClass}>
        Código do autenticador
      </label>
      <div className="flex flex-wrap gap-3">
        <input
          {...fieldA11y(id, state?.message, true)}
          name="code"
          type="text"
          inputMode="numeric"
          autoComplete="one-time-code"
          pattern="\d{6}"
          maxLength={6}
          required
          className={`${inputClass} max-w-48 font-mono tracking-[0.2em]`}
          placeholder="000000"
        />
        <button type="submit" disabled={pending} className={buttonSecondary}>
          {pending ? "Gerando…" : "Gerar códigos novos"}
        </button>
      </div>
      <p id={fieldHintId(id)} className="text-xs text-foreground-muted">
        Os códigos antigos param de valer.
      </p>
    </form>
  );
}

/** Trocar de celular: um fator agora (app ou recuperação) e o cadastro recomeça. */
export function ReplaceAuthenticatorForm() {
  const [state, formAction, pending] = useActionState<ReplaceAuthenticatorState, FormData>(
    replaceAuthenticator,
    undefined,
  );
  const formRef = useRef<HTMLFormElement>(null);
  useFocusFirstError(formRef, state);
  const id = "replace-authenticator-code";
  return (
    <form ref={formRef} action={formAction} className="flex flex-col gap-3">
      {state?.message ? <FormAlert id={fieldErrorId(id)}>{state.message}</FormAlert> : null}
      <label htmlFor={id} className={fieldLabelClass}>
        Código do app ou de recuperação
      </label>
      <div className="flex flex-wrap gap-3">
        <input
          {...fieldA11y(id, state?.message, true)}
          name="code"
          type="text"
          autoComplete="one-time-code"
          maxLength={24}
          required
          className={`${inputClass} max-w-64 font-mono`}
        />
        <button type="submit" disabled={pending} className={buttonSecondary}>
          {pending ? "Conferindo…" : "Trocar de aparelho"}
        </button>
      </div>
      <p id={fieldHintId(id)} className="text-xs text-foreground-muted">
        O autenticador atual e os códigos de recuperação deixam de valer; o painel fica fechado até você cadastrar o
        aparelho novo, logo em seguida.
      </p>
    </form>
  );
}
