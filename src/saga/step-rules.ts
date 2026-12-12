/**
 * Regras puras sobre passos e saídas de passo, sem banco: quantas tentativas
 * cada passo tem, como a saída de um passo entra no contexto e como ler o
 * código de erro que um passo deixou.
 */

import {
  DEFAULT_MAX_ATTEMPTS_PER_STEP,
  DEFAULT_RETRIABLE_MAX_ATTEMPTS,
  type SagaDefinition,
  type SagaStep,
} from "./types";

/** O que os passos já produziram (a saída de cada um, somada). */
export type Context = Record<string, unknown>;

/** Tentativas do passo: o dele, senão o padrão do papel (retentável insiste mais). */
export function stepMaxAttempts(definition: SagaDefinition<never>, step: SagaStep<never>): number {
  if (step.maxAttempts) return step.maxAttempts;
  if (step.kind === "retriable") return DEFAULT_RETRIABLE_MAX_ATTEMPTS;
  return definition.maxAttemptsPerStep ?? DEFAULT_MAX_ATTEMPTS_PER_STEP;
}

export function mergeOutput(context: Context, output: unknown): Context {
  if (!output || typeof output !== "object" || Array.isArray(output)) return context;
  return { ...context, ...(output as Context) };
}

/** Código de erro que a resposta de um passo remoto deixou no log do passo. */
export function outputCode(output: unknown): string {
  const code = output && typeof output === "object" ? (output as Record<string, unknown>).code : null;
  return typeof code === "string" ? code : "remote_failure";
}

/**
 * Saga que começou a compensar antes de `failure_code` existir: o código
 * estava no começo de `last_error` — se ainda for um código, e não o erro
 * técnico de um retry que escreveu por cima.
 */
export function legacyFailureCode(lastError: string | null): string {
  const head = lastError?.split(":")[0]?.trim() ?? "";
  return /^[a-z][a-z0-9_]*$/.test(head) ? head : "resumed";
}

export function isSkipped(output: unknown): boolean {
  return Boolean(output && typeof output === "object" && (output as Record<string, unknown>).skipped === true);
}
