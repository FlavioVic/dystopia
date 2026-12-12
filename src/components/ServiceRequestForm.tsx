"use client";

import Link from "next/link";
import { useActionState, useRef } from "react";
import {
  Field,
  FieldError,
  FormAlert,
  TextAreaField,
  buttonPrimary,
  fieldErrorId,
  fieldLabelClass,
} from "@/components/Kit";
import { useFocusFirstError } from "@/components/useFocusFirstError";
import { requestService, type ServiceRequestState } from "@/lib/actions/services";
import { SERVICES, type ServiceKind } from "@/lib/services-catalog";
import { MAX_DETAILS_LENGTH } from "@/lib/validation/service-request";

export function ServiceRequestForm({ defaultKind }: { defaultKind?: ServiceKind | undefined }) {
  const [state, formAction, pending] = useActionState<ServiceRequestState, FormData>(requestService, undefined);
  const formRef = useRef<HTMLFormElement>(null);
  useFocusFirstError(formRef, state);

  if (state?.protocol) {
    return (
      <div className="dys-frame flex flex-col gap-4 p-8" role="status">
        <p className="label text-foreground-muted">Solicitação registrada</p>
        <p className="font-mono text-3xl font-semibold">{state.protocol}</p>
        <p className="text-base leading-relaxed text-foreground-muted">
          Guarde o protocolo. O retorno é feito pelo e-mail informado. Nenhuma intervenção começa sem orçamento
          aprovado.
        </p>
      </div>
    );
  }

  const err = state?.errors ?? {};
  const values = state?.values ?? {};

  return (
    <form ref={formRef} action={formAction} className="flex flex-col gap-5" noValidate>
      {state?.message ? <FormAlert>{state.message}</FormAlert> : null}

      <fieldset aria-describedby={err.kind ? fieldErrorId("sr-kind") : undefined}>
        <legend className={fieldLabelClass}>Serviço</legend>
        <div className="mt-3 grid gap-2 sm:grid-cols-2">
          {SERVICES.map((s, index) => (
            <label
              key={s.kind}
              // O rádio é visualmente oculto: o foco de teclado aparece no rótulo, como no resto do site.
              className="flex cursor-pointer items-center gap-3 border border-border px-4 py-3 text-sm has-[:checked]:border-foreground has-[:checked]:bg-foreground has-[:checked]:text-background has-[:focus-visible]:shadow-[0_0_0_2px_var(--background),0_0_0_4px_var(--foreground)]"
            >
              <input
                type="radio"
                name="kind"
                value={s.kind}
                defaultChecked={(values.kind || defaultKind) === s.kind}
                // Rádio não aceita aria-invalid: sem serviço válido, o foco do erro
                // cai no primeiro (ver useFocusFirstError) e o grupo lê o erro.
                data-invalid={index === 0 && err.kind ? true : undefined}
                className="sr-only"
              />
              <span className="serial opacity-70">{s.serial.slice(-2)}</span>
              {s.name}
            </label>
          ))}
        </div>
        <FieldError id={fieldErrorId("sr-kind")} message={err.kind} />
      </fieldset>

      <div className="grid gap-5 sm:grid-cols-2">
        <Field
          id="sr-name"
          label="Nome"
          name="name"
          autoComplete="name"
          defaultValue={values.name ?? ""}
          error={err.name}
        />
        <Field
          id="sr-email"
          label="E-mail"
          name="email"
          type="email"
          autoComplete="email"
          defaultValue={values.email ?? ""}
          error={err.email}
        />
      </div>

      <Field
        id="sr-phone"
        label="Telefone / WhatsApp (opcional)"
        name="phone"
        type="tel"
        autoComplete="tel"
        placeholder="(11) 91234-5678"
        defaultValue={values.phone ?? ""}
        error={err.phone}
      />

      <TextAreaField
        id="sr-details"
        label="Descrição da necessidade"
        name="details"
        rows={6}
        maxLength={MAX_DETAILS_LENGTH}
        defaultValue={values.details ?? ""}
        placeholder="Equipamento, sintomas, prazo, orçamento disponível. Seja preciso."
        error={err.details}
      />

      <button type="submit" disabled={pending} className={`${buttonPrimary} self-start`}>
        {pending ? "Registrando…" : "Registrar solicitação"}
      </button>
      <p className="text-xs leading-relaxed text-foreground-muted">
        Os dados servem só para responder a este pedido. Veja a{" "}
        <Link href="/privacidade" className="text-foreground underline underline-offset-4">
          política de privacidade
        </Link>
        .
      </p>
    </form>
  );
}
