"use client";

import Link from "next/link";
import { useActionState, useRef, type ReactNode } from "react";
import { Field, FormAlert, buttonPrimary } from "@/components/Kit";
import { useFocusFirstError } from "@/components/useFocusFirstError";
import { login, signup, type AuthState } from "@/lib/actions/auth";
import { RETURN_PARAM, withReturnPath } from "@/lib/return-path";

/**
 * `notice`: aviso neutro acima do formulário (ex.: senha acabou de ser redefinida).
 * `returnTo`: página de origem (já conferida pela página), para onde a pessoa
 * volta depois de entrar ou se cadastrar — e que passa adiante se ela trocar
 * de login para cadastro no meio.
 * `children`: bloco entre a apresentação e o formulário (a conta demo).
 */
export function AuthForm({
  mode,
  notice,
  returnTo = null,
  children,
}: {
  mode: "login" | "signup";
  notice?: string | undefined;
  returnTo?: string | null;
  children?: ReactNode;
}) {
  const action = mode === "signup" ? signup : login;
  const [state, formAction, pending] = useActionState<AuthState, FormData>(action, undefined);
  const formRef = useRef<HTMLFormElement>(null);
  useFocusFirstError(formRef, state);

  const isSignup = mode === "signup";

  return (
    <div className="mx-auto w-full max-w-sm px-4 py-16 sm:py-20">
      <p className="label text-foreground-muted">{isSignup ? "Registro / Nova ficha" : "Acesso / Identificação"}</p>
      <h1 className="display-2 display-2--narrow mt-4">{isSignup ? "Registro" : "Identificação"}</h1>
      <p className="mt-3 text-sm text-foreground-muted">
        {isSignup
          ? "Abra sua ficha para registrar aquisições e acompanhar pedidos."
          : "Apresente suas credenciais. Tentativas são registradas."}
      </p>

      {children}

      <form ref={formRef} action={formAction} className="mt-7 flex flex-col gap-4" noValidate>
        {returnTo ? <input type="hidden" name={RETURN_PARAM} value={returnTo} /> : null}
        {state?.message ? (
          <FormAlert>{state.message}</FormAlert>
        ) : notice ? (
          <p role="status" className="border border-foreground px-4 py-3 text-sm text-foreground">
            {notice}
          </p>
        ) : null}

        {isSignup ? (
          <Field
            id="name"
            label="Nome"
            name="name"
            type="text"
            autoComplete="name"
            defaultValue={state?.values?.name ?? ""}
            placeholder="Seu nome"
            error={state?.errors?.name}
          />
        ) : null}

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

        <div className="flex flex-col gap-1.5">
          <Field
            id="password"
            label="Senha"
            name="password"
            type="password"
            autoComplete={isSignup ? "new-password" : "current-password"}
            placeholder={isSignup ? "Mín. 8 caracteres" : "Sua senha"}
            error={state?.errors?.password}
          />
          {isSignup ? null : (
            <Link
              href="/entrar/esqueci"
              className="self-end text-xs text-foreground-muted underline underline-offset-4 hover:text-foreground"
            >
              Esqueci minha senha
            </Link>
          )}
        </div>

        <button type="submit" disabled={pending} className={`mt-2 w-full ${buttonPrimary}`}>
          {pending ? "Verificando…" : isSignup ? "Abrir ficha" : "Identificar-se"}
        </button>
        {isSignup ? (
          <p className="text-xs leading-relaxed text-foreground-muted">
            Ao criar a conta, seus dados são tratados como descrito na{" "}
            <Link href="/privacidade" className="text-foreground underline underline-offset-4">
              política de privacidade
            </Link>
            .
          </p>
        ) : null}
      </form>

      <p className="mt-6 text-sm text-foreground-muted">
        {isSignup ? (
          <>
            Já possui ficha?{" "}
            <Link href={withReturnPath("/entrar", returnTo)} className="text-foreground underline underline-offset-4">
              Identificar-se
            </Link>
          </>
        ) : (
          <>
            Sem ficha?{" "}
            <Link href={withReturnPath("/cadastro", returnTo)} className="text-foreground underline underline-offset-4">
              Abrir registro
            </Link>
          </>
        )}
      </p>
    </div>
  );
}
