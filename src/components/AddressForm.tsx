"use client";

import { useActionState, useRef } from "react";
import { Field } from "@/components/Kit";
import { useFocusFirstError } from "@/components/useFocusFirstError";
import { saveAddress, type AddressState } from "@/lib/actions/addresses";

/** Cadastro de endereço na conta. Mesma validação do checkout (`validation/address`). */
export function AddressForm({ hasAddresses }: { hasAddresses: boolean }) {
  const [state, formAction, pending] = useActionState<AddressState, FormData>(saveAddress, undefined);
  const formRef = useRef<HTMLFormElement>(null);
  useFocusFirstError(formRef, state);
  const errors = state?.errors ?? {};
  // Recusa devolve o que foi digitado: o React limpa o formulário depois da action.
  const typed = state?.values ?? {};
  const field = (name: string) => ({ id: `address-${name}`, name, defaultValue: typed[name], error: errors[name] });

  return (
    <form
      ref={formRef}
      action={formAction}
      className="flex flex-col gap-4 rounded-xl border border-border bg-background-elevated p-4"
    >
      <h2 className="label text-foreground-muted">Novo endereço</h2>

      <div className="grid gap-3 sm:grid-cols-2">
        <Field {...field("label")} label="Apelido" placeholder="Casa, Trabalho…" />
        <Field {...field("recipientName")} label="Destinatário" autoComplete="name" />
        <Field
          {...field("zipCode")}
          label="CEP"
          inputMode="numeric"
          autoComplete="postal-code"
          placeholder="00000-000"
        />
        <Field {...field("street")} label="Rua" autoComplete="address-line1" />
        <Field {...field("number")} label="Número" />
        <Field {...field("complement")} label="Complemento (opcional)" autoComplete="address-line2" />
        <Field {...field("neighborhood")} label="Bairro" />
        <Field {...field("city")} label="Cidade" autoComplete="address-level2" />
        <Field {...field("state")} label="UF" autoComplete="address-level1" placeholder="SP" maxLength={2} />
      </div>

      <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" name="isDefault" defaultChecked={!hasAddresses} className="accent-[var(--accent)]" />
        Usar como endereço padrão
      </label>

      <div className="flex flex-wrap items-center gap-3">
        <button
          type="submit"
          disabled={pending}
          className="rounded-lg bg-primary px-4 py-2 label text-primary-foreground disabled:opacity-50"
        >
          {pending ? "Salvando…" : "Salvar endereço"}
        </button>
        {/* Região viva desde o início: "salvo" ou o motivo da recusa é anunciado. */}
        <p role="status" className="text-xs text-foreground">
          {state?.message ?? null}
        </p>
      </div>
    </form>
  );
}
