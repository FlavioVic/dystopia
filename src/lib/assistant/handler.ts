/**
 * `POST /api/assistente` sem o Next: origem, validação, limite por IP, teto do
 * site, a conversa e a tradução de erro em resposta. A rota só junta sessão,
 * IP e config — é assim que dá para testar tudo isto contra o banco real.
 */

import { db } from "@/db";
import { getActiveCoupons } from "@/lib/data/products";
import { formatPriceCents } from "@/lib/format";
import { createLogger } from "@/lib/logger";
import { limitFromEnv } from "@/lib/rate-limit-config";
import { parseAssistantRequest } from "@/lib/validation/assistant";
import { consumeRateLimit, type RateLimitRule } from "@/services/rate-limit";
import { answer } from "./agent";
import { consumeAssistantBudget } from "./budget";
import { buildSystemPrompt } from "./prompt";
import { AssistantBusyError, AssistantUnavailableError, type CompleteChat } from "./provider";
import { ASSISTANT_TOOLS, type AssistantContext, categoryHints, runTool } from "./tools";

const log = createLogger("assistente");

// Cada mensagem custa tokens da cota do provedor (que é da loja inteira):
// limite por IP para uma pessoa só não esgotar o assistente de todo mundo. A
// janela do dia fica bem abaixo do teto do site (`budget.ts`): um IP sozinho,
// em rajadas, não desliga o assistente dos outros.
export const ASSISTANT_LIMITS = {
  burst: { limit: limitFromEnv("ASSISTANT_LIMIT_PER_10MIN", 20), windowSeconds: 10 * 60 },
  ipDaily: { limit: limitFromEnv("ASSISTANT_LIMIT_PER_DAY", 40), windowSeconds: 24 * 60 * 60 },
} satisfies Record<string, RateLimitRule>;

/** "12 min" na janela curta, "9 h" na do dia ("540 min" não se lê). */
function waitText(seconds: number): string {
  const minutes = Math.ceil(seconds / 60);
  return minutes > 90 ? `${Math.ceil(minutes / 60)} h` : `${minutes} min`;
}

/** Conta a mensagem em `key`; devolve quanto esperar se passou do limite, ou `null`. */
async function refused(key: string, rule: RateLimitRule): Promise<string | null> {
  const { allowed, retryAfterSeconds } = await consumeRateLimit(db, key, rule);
  return allowed ? null : waitText(retryAfterSeconds);
}

/**
 * Só aceita chamada da própria página. Sem isto, outro site poderia fazer o
 * navegador de um visitante logado conversar (e registrar orçamento) em nome
 * dele. `fetch` de outra origem com JSON já esbarra no CORS, mas não se
 * depende disso.
 */
export function isSameOrigin(headers: Headers): boolean {
  const origin = headers.get("origin");
  const host = headers.get("x-forwarded-host") ?? headers.get("host");
  if (!origin || !host) return false;
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

export type AssistantResponse = {
  status: number;
  body: { reply: string } | { error: string };
};

export async function handleAssistantMessage(input: {
  headers: Headers;
  body: unknown;
  context: AssistantContext;
  complete: CompleteChat;
}): Promise<AssistantResponse> {
  if (!isSameOrigin(input.headers)) return { status: 403, body: { error: "Origem não permitida." } };

  const parsed = parseAssistantRequest(input.body);
  if (!parsed.ok) return { status: 400, body: { error: parsed.error } };

  const { ip } = input.context;
  const limit =
    (await refused(`assistant:ip:${ip}`, ASSISTANT_LIMITS.burst)) ??
    (await refused(`assistant:ip-day:${ip}`, ASSISTANT_LIMITS.ipDaily));
  if (limit) return { status: 429, body: { error: `Limite de mensagens atingido. Nova tentativa em ${limit}.` } };

  // Teto do site, depois do limite por IP (IP barrado não gasta o teto de
  // todos). Estourou: o provedor não é chamado, e o painel acusa o alerta.
  const budget = await consumeAssistantBudget();
  if (!budget.allowed) {
    log.warn("teto do assistente: mensagem recusada sem chamar o provedor");
    return {
      status: 503,
      body: {
        error: `O assistente atingiu o limite de conversas do dia e volta em cerca de ${waitText(budget.retryAfterSeconds)}. Enquanto isso, a busca da loja e o pedido de orçamento em Serviços seguem funcionando.`,
      },
    };
  }

  const [categories, coupons] = await Promise.all([categoryHints(), getActiveCoupons()]);
  const systemPrompt = buildSystemPrompt({
    loggedIn: input.context.userId !== null,
    categories,
    coupons: coupons.map((coupon) => {
      const value =
        coupon.discountType === "percentage" ? `${coupon.discountValue}%` : formatPriceCents(coupon.discountValue);
      return `${coupon.code}: ${value} acima de ${formatPriceCents(coupon.minOrderCents)}`;
    }),
  });

  try {
    const { reply, toolsUsed } = await answer({
      systemPrompt,
      history: parsed.value.history,
      tools: ASSISTANT_TOOLS,
      complete: input.complete,
      runTool: (name, args) => runTool(name, args, input.context),
    });
    log.info("resposta", { tools: toolsUsed, loggedIn: input.context.userId !== null });
    return { status: 200, body: { reply } };
  } catch (error) {
    if (error instanceof AssistantBusyError) {
      return {
        status: 503,
        body: { error: `Muitas perguntas ao mesmo tempo. Tente de novo em ${error.retryAfterSeconds} s.` },
      };
    }
    if (error instanceof AssistantUnavailableError) {
      log.error("provedor indisponível", { error: error.message });
      return { status: 503, body: { error: "Assistente indisponível no momento." } };
    }
    throw error;
  }
}
