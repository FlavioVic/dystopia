/**
 * Teto GLOBAL do assistente: quantas mensagens o site inteiro manda ao
 * provedor do modelo numa janela de 24 h.
 *
 * O limite por IP (`handler.ts`) segura uma pessoa; não segura muitos
 * visitantes ao mesmo tempo, nem um robô com muitos IPs — e a conta do
 * provedor é uma só. Este teto é o que limita a conta: passou dele, o
 * assistente avisa que volta mais tarde SEM chamar o provedor, e o painel e o
 * e-mail do cron acusam um alerta crítico (`lib/observability.ts`).
 *
 * Contado no mesmo mecanismo do limite por IP (`services/rate-limit`: um UPSERT
 * atômico no Postgres), numa chave só para o site: mensagens simultâneas em
 * instâncias diferentes não passam do teto.
 *
 * Cada mensagem custa no máximo `MAX_TOOL_ROUNDS + 1` chamadas ao modelo
 * (`agent.ts`), cada uma com até 1.200 tokens de saída (`provider.ts`).
 */

import { db } from "@/db";
import type { AssistantBudgetUsage } from "@/lib/observability";
import { limitFromEnv } from "@/lib/rate-limit-config";
import { consumeRateLimit, peekRateLimit, type RateLimitResult, type RateLimitRule } from "@/services/rate-limit";

export const ASSISTANT_BUDGET_KEY = "assistant:budget";

// Padrão conservador para uma loja de portfólio: folga para um dia de visita
// alta, e o pior caso (5 chamadas por mensagem) cabe numa conta pequena.
export const ASSISTANT_BUDGET: RateLimitRule = {
  limit: limitFromEnv("ASSISTANT_DAILY_BUDGET", 200),
  windowSeconds: 24 * 60 * 60,
};

/** Conta uma mensagem no teto do site. Só depois do limite por IP: IP barrado não gasta o teto de todos. */
export function consumeAssistantBudget(): Promise<RateLimitResult> {
  return consumeRateLimit(db, ASSISTANT_BUDGET_KEY, ASSISTANT_BUDGET);
}

/** Quanto do teto já foi usado na janela aberta, sem gastar nada (painel e alerta). */
export async function readAssistantBudget(): Promise<AssistantBudgetUsage | null> {
  const usage = await peekRateLimit(db, ASSISTANT_BUDGET_KEY, ASSISTANT_BUDGET);
  if (!usage) return null;
  return { used: usage.hits, limit: ASSISTANT_BUDGET.limit, resetsInSeconds: usage.resetsInSeconds };
}
