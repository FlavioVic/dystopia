/**
 * Caso de uso: trocar a senha estando logado (`/conta/seguranca`).
 *
 * O efeito é o da troca pelo link (`password-reset.ts`): os outros logins
 * caem, os aparelhos conhecidos são esquecidos (um cookie copiado não fica
 * fora do limite da conta) e os links de redefinição pendentes deixam de
 * valer. A diferença: esta sessão continua, porque quem troca está aqui.
 *
 * - Pede a senha atual: quem acha uma sessão aberta (o computador emprestado)
 *   não troca a senha sem ela.
 * - Limite por conta, contado a cada tentativa: sem ele, a sessão aberta vira
 *   um jeito de testar senhas sem o limite do login.
 * - A senha nova passa pela mesma regra do cadastro (vazamento), conferida só
 *   depois da senha atual: o filtro que a política pede.
 * - A conta demo não troca de senha: ela está publicada em /sobre.
 */

import { db } from "@/db";
import { isDemoAccount } from "@/lib/site";
import { passwordMatches, setPassword } from "@/services/accounts";
import { forgetDevices } from "@/services/known-devices";
import { revokePasswordResets } from "@/services/password-resets";
import { consumeRateLimit, type RateLimitRule } from "@/services/rate-limit";
import { revokeOtherSessions } from "@/services/sessions";
import { breachedPasswordMessage } from "./password-policy";

export const PASSWORD_CHANGE_LIMIT: RateLimitRule = { limit: 5, windowSeconds: 15 * 60 };

export type PasswordChangeResult =
  | { ok: true; otherSessionsEnded: number }
  | { ok: false; reason: "demo-account" | "wrong-password" }
  | { ok: false; reason: "limited"; retryAfterSeconds: number }
  | { ok: false; reason: "breached"; message: string };

export type PasswordChangeDeps = {
  /** A senha nova é proibida? Devolve a mensagem para o campo (padrão: Pwned Passwords). */
  checkNewPassword?: (password: string) => Promise<string | null>;
};

export async function changePassword(
  input: { userId: string; email: string; currentSessionToken: string; currentPassword: string; newPassword: string },
  deps: PasswordChangeDeps = {},
): Promise<PasswordChangeResult> {
  if (isDemoAccount(input.email)) return { ok: false, reason: "demo-account" };

  const limit = await consumeRateLimit(db, `password-change:user:${input.userId}`, PASSWORD_CHANGE_LIMIT);
  if (!limit.allowed) return { ok: false, reason: "limited", retryAfterSeconds: limit.retryAfterSeconds };

  if (!(await passwordMatches(db, input.userId, input.currentPassword))) return { ok: false, reason: "wrong-password" };

  const breached = await (deps.checkNewPassword ?? breachedPasswordMessage)(input.newPassword);
  if (breached) return { ok: false, reason: "breached", message: breached };

  // Trocar, derrubar os outros logins, esquecer os aparelhos e anular os
  // links: juntos ou nada.
  const otherSessionsEnded = await db.transaction(async (tx) => {
    await setPassword(tx, input.userId, input.newPassword);
    const ended = await revokeOtherSessions(tx, input.userId, input.currentSessionToken);
    await forgetDevices(tx, input.userId);
    await revokePasswordResets(tx, input.userId);
    return ended;
  });
  return { ok: true, otherSessionsEnded };
}
