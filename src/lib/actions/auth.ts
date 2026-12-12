"use server";

import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { db } from "@/db";
import { completeMfaSession, endSession, startSession } from "@/lib/session";
import { CART_COOKIE } from "@/lib/data/cart";
import { getPendingMfaUser } from "@/lib/data/auth";
import { attemptLogin } from "@/application/login";
import { limitSecondFactor } from "@/application/mfa";
import { breachedPasswordMessage } from "@/application/password-policy";
import { retryMessage } from "@/lib/action-limits";
import { readKnownDeviceToken, rememberThisDevice } from "@/lib/known-device";
import { limitFromEnv } from "@/lib/rate-limit-config";
import { getRequestIp } from "@/lib/request-ip";
import { RETURN_PARAM, safeReturnPath, withReturnPath } from "@/lib/return-path";
import { parseLoginForm, parseSignupForm } from "@/lib/validation/account";
import { PermanentError } from "@/shared/errors";
import { registerAccount, type Account } from "@/services/accounts";
import { claimGuestCart } from "@/services/carts";
import { hasConfirmedMfa, verifySecondFactor } from "@/services/mfa";
import { consumeRateLimit, type RateLimitRule } from "@/services/rate-limit";

export type AuthState =
  | {
      errors?: { name?: string; email?: string; password?: string };
      message?: string;
      values?: { name?: string; email?: string };
    }
  | undefined;

// Cadastro: por IP. O número muda por variável só para a stack de teste
// (vários cadastros do mesmo IP); o padrão é o de produção. O limite do login
// (por IP e por conta) mora no caso de uso, `application/login.ts`.
const SIGNUP_RULE: RateLimitRule = { limit: limitFromEnv("SIGNUP_LIMIT_PER_HOUR", 5), windowSeconds: 60 * 60 };

async function rateLimited(action: string, rule: RateLimitRule): Promise<string | null> {
  const { allowed, retryAfterSeconds } = await consumeRateLimit(db, `${action}:ip:${await getRequestIp()}`, rule);
  return allowed ? null : retryMessage(retryAfterSeconds);
}

/**
 * Para onde voltar depois de entrar: o campo escondido do formulário, que veio
 * da URL (`?volta=`). Conferido de novo aqui — só caminho interno, nunca
 * outro domínio (ver `lib/return-path.ts`).
 */
function returnPathFrom(formData: FormData): string | null {
  return safeReturnPath(formData.get(RETURN_PARAM));
}

/**
 * Senha conferida. Com autenticador cadastrado, a sessão nasce pendente e a
 * pessoa vai digitar o código (o destino de volta vai junto); sem, já é login
 * e ela volta para onde estava. Sem destino, admin sem autenticador é mandado
 * cadastrar um (o painel exige) e cliente vai para a conta.
 */
async function signIn(account: Account, returnTo: string | null): Promise<never> {
  const mfa = await hasConfirmedMfa(db, account.id);
  await startSession({ userId: account.id, mfaPending: mfa });
  if (mfa) redirect(withReturnPath("/entrar/verificacao", returnTo));
  await rememberThisDevice(account.id);
  await claimCart(account.id);
  redirect(returnTo ?? (account.role === "admin" ? "/conta/seguranca" : "/conta"));
}

/** Leva junto o carrinho de visitante, se houver. */
async function claimCart(userId: string): Promise<void> {
  const token = (await cookies()).get(CART_COOKIE)?.value;
  if (token) await claimGuestCart(db, token, userId);
}

export async function signup(_prev: AuthState, formData: FormData): Promise<AuthState> {
  // O que a pessoa digitou volta para o formulário (a senha nunca).
  const echo = { name: String(formData.get("name") ?? ""), email: String(formData.get("email") ?? "") };
  const parsed = parseSignupForm(formData);
  if (!parsed.ok) return { errors: parsed.errors, values: echo };
  const { values } = parsed;

  const limited = await rateLimited("signup", SIGNUP_RULE);
  if (limited) return { message: limited, values: echo };

  const breached = await breachedPasswordMessage(values.password);
  if (breached) return { errors: { password: breached }, values: echo };

  let account: Account;
  try {
    account = await registerAccount(db, values);
  } catch (error) {
    if (error instanceof PermanentError && error.code === "email_taken") {
      return { errors: { email: error.message }, values: echo };
    }
    throw error;
  }
  return signIn(account, returnPathFrom(formData));
}

export async function login(_prev: AuthState, formData: FormData): Promise<AuthState> {
  const echo = { email: String(formData.get("email") ?? "") };
  const parsed = parseLoginForm(formData);
  if (!parsed.ok) return { message: "E-mail ou senha inválidos.", values: echo };
  const { email, password } = parsed.values;

  const result = await attemptLogin({
    email,
    password,
    ip: await getRequestIp(),
    deviceToken: await readKnownDeviceToken(),
  });
  if (result.status === "limited") {
    const message =
      result.scope === "account"
        ? `${retryMessage(result.retryAfterSeconds)} No aparelho onde você já costuma entrar, o login segue liberado.`
        : retryMessage(result.retryAfterSeconds);
    return { message, values: echo };
  }
  if (result.status === "invalid") return { message: "E-mail ou senha inválidos.", values: echo };
  return signIn(result.account, returnPathFrom(formData));
}

export type MfaLoginState = { message?: string } | undefined;

/** Código barrado: quanto esperar e o caminho que segue aberto. */
const SECOND_FACTOR_LIMIT_HINT = {
  account: (seconds: number) =>
    `${retryMessage(seconds)} No navegador onde você já entrou com o código, ele segue liberado — e um código de recuperação entra daqui mesmo.`,
  device: (seconds: number) => `${retryMessage(seconds)} Um código de recuperação entra mesmo assim.`,
  recovery: (seconds: number) => retryMessage(seconds),
} satisfies Record<string, (seconds: number) => string>;

/** Segunda etapa do login: código do autenticador ou de recuperação. */
export async function verifyLoginCode(_prev: MfaLoginState, formData: FormData): Promise<MfaLoginState> {
  const returnTo = returnPathFrom(formData);
  const pending = await getPendingMfaUser();
  if (!pending) redirect(withReturnPath("/entrar", returnTo));

  // 6 dígitos são 1 milhão de chances; com o limite, chutar leva anos. Ele
  // conta por origem (ver `application/mfa.ts`): quem só tem a senha tranca os
  // navegadores desconhecidos, não o do dono nem o código de recuperação.
  const code = String(formData.get("code") ?? "");
  const limit = await limitSecondFactor({
    userId: pending.id,
    code,
    ip: await getRequestIp(),
    deviceToken: await readKnownDeviceToken(),
  });
  if (!limit.allowed) return { message: SECOND_FACTOR_LIMIT_HINT[limit.scope](limit.retryAfterSeconds) };

  const result = await verifySecondFactor(db, pending.id, code);
  if (!result) return { message: "Código inválido ou já usado." };
  if (!(await completeMfaSession())) redirect(withReturnPath("/entrar", returnTo));

  await rememberThisDevice(pending.id, { secondFactor: true });
  await claimCart(pending.id);
  // Código de recuperação gasto: a tela de segurança avisa para gerar outros,
  // antes de qualquer destino.
  redirect(result.method === "recovery" ? "/conta/seguranca?recuperacao=1" : (returnTo ?? "/admin"));
}

export async function logout(): Promise<void> {
  await endSession();
  redirect("/entrar");
}
