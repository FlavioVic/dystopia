/**
 * Casos de uso do autenticador (MFA) da conta: ligar, e o limite de
 * tentativas do código.
 *
 * Ligar cruza dois donos — o autenticador (`services/mfa`) e as sessões
 * (`services/sessions`) — numa transação só: o primeiro código certo liga o
 * MFA e derruba as outras sessões da conta, que foram abertas só com senha.
 * Ou as duas coisas acontecem, ou nenhuma.
 */

import { db } from "@/db";
import { limitFromEnv } from "@/lib/rate-limit-config";
import { findKnownDevice } from "@/services/known-devices";
import { confirmEnrollment, secondFactorKind } from "@/services/mfa";
import { consumeRateLimit, type RateLimitRule } from "@/services/rate-limit";
import { revokeOtherSessions } from "@/services/sessions";

/** Códigos de recuperação quando o código confere; `null` quando não. */
export async function confirmMfaEnrollment(input: {
  userId: string;
  /** Sessão de quem está ligando: é a única que continua aberta. */
  currentSessionToken: string;
  code: string;
}): Promise<string[] | null> {
  return db.transaction(async (tx) => {
    const codes = await confirmEnrollment(tx, input.userId, input.code);
    if (codes) await revokeOtherSessions(tx, input.userId, input.currentSessionToken);
    return codes;
  });
}

/**
 * Limite do código, por ORIGEM. Só por conta, quem tem a senha do admin
 * chegava à tela do código e errava de propósito: o contador enchia e o dono
 * ficava um dia sem entrar. Agora, com o desenho do login (decisão 18):
 *
 * - navegador desconhecido: o contador da conta, como antes. O teto de chutes
 *   de quem não é o dono continua o mesmo — 20 por dia, somando todos os IPs
 *   e navegadores;
 * - navegador onde o dono já passou pelo código (`secondFactorAt` do
 *   aparelho conhecido): contador próprio. O ataque não chega nele, e para
 *   ter um é preciso ter acertado o código ali antes;
 * - código de recuperação: por IP, só anti-automação. São 10 códigos de
 *   80 bits — chute nenhum chega perto, então ele não precisa (nem deve)
 *   dividir a trava da conta: é a saída do dono num navegador novo.
 *
 * Por que não por IP ou por sessão de login (sem a conta): o atacante tem a
 * senha, então troca de IP e abre sessão pendente à vontade — o chute no
 * código de 6 dígitos voltaria a não ter teto.
 */
export const MFA_LIMITS = {
  // Código do autenticador. Duas janelas: a curta segura a rajada, a diária
  // é a que faz o chute levar anos.
  burst: { limit: limitFromEnv("MFA_LIMIT_PER_15MIN", 5), windowSeconds: 15 * 60 },
  daily: { limit: limitFromEnv("MFA_LIMIT_PER_DAY", 20), windowSeconds: 24 * 60 * 60 },
  // Código de recuperação, por IP.
  recovery: { limit: 10, windowSeconds: 15 * 60 },
} satisfies Record<string, RateLimitRule>;

export type SecondFactorLimit =
  | { allowed: true }
  /**
   * `account`: a conta está trancada para navegador desconhecido (no do dono,
   * e com código de recuperação, segue aberto); `device`: o navegador do dono
   * no limite próprio; `recovery`: este IP no limite de códigos de recuperação.
   */
  | { allowed: false; scope: "account" | "device" | "recovery"; retryAfterSeconds: number };

type Counter = { key: string; rule: RateLimitRule };

/** Qual contador vale para esta tentativa. */
async function secondFactorCounters(input: {
  userId: string;
  code: string;
  ip: string;
  deviceToken?: string | undefined;
}): Promise<{ scope: "account" | "device" | "recovery"; counters: Counter[] }> {
  if (secondFactorKind(input.code) === "recovery") {
    return { scope: "recovery", counters: [{ key: `mfa-recovery:ip:${input.ip}`, rule: MFA_LIMITS.recovery }] };
  }
  const device = input.deviceToken ? await findKnownDevice(db, input.deviceToken) : null;
  if (device && device.userId === input.userId && device.secondFactorAt) {
    return {
      scope: "device",
      counters: [
        { key: `mfa:device:${device.id}`, rule: MFA_LIMITS.burst },
        { key: `mfaDaily:device:${device.id}`, rule: MFA_LIMITS.daily },
      ],
    };
  }
  return {
    scope: "account",
    counters: [
      { key: `mfa:user:${input.userId}`, rule: MFA_LIMITS.burst },
      { key: `mfaDaily:user:${input.userId}`, rule: MFA_LIMITS.daily },
    ],
  };
}

/**
 * Conta uma tentativa de segundo fator (login, cadastro, códigos novos, troca
 * de celular) — antes de conferir o código, como no login: tentativas
 * simultâneas não passam do limite.
 */
export async function limitSecondFactor(input: {
  userId: string;
  code: string;
  /** Chave de IP da requisição (`lib/request-ip`). */
  ip: string;
  /** Cookie `known_device` deste navegador, se houver. */
  deviceToken?: string | undefined;
}): Promise<SecondFactorLimit> {
  const { scope, counters } = await secondFactorCounters(input);
  for (const { key, rule } of counters) {
    const result = await consumeRateLimit(db, key, rule);
    if (!result.allowed) return { allowed: false, scope, retryAfterSeconds: result.retryAfterSeconds };
  }
  return { allowed: true };
}
