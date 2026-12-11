import { cache } from "react";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { and, eq, gt } from "drizzle-orm";
import { isPasswordResetLinkValid } from "@/application/password-reset";
import { db, type Executor } from "@/db";
import { mfaCredentials, sessions, users } from "@/db/schema";
import { PATHNAME_HEADER, withReturnPath } from "@/lib/return-path";
import { readSessionToken } from "@/lib/session";
import { hashSessionToken } from "@/services/sessions";

export type CurrentUser = {
  id: string;
  name: string;
  email: string;
  role: "customer" | "admin";
  /** Autenticador confirmado. Sem ele, admin não entra no painel. */
  mfaEnabled: boolean;
};

/**
 * A sessão de um token, conferida no banco: existe, não venceu, e de quem é.
 * Uma query só (sessão + usuário + MFA). Recebe o executor para os testes
 * provarem a regra sem cookie.
 */
export async function lookupSession(executor: Executor, token: string) {
  const [row] = await executor
    .select({
      id: users.id,
      name: users.name,
      email: users.email,
      role: users.role,
      mfaPending: sessions.mfaPending,
      mfaConfirmedAt: mfaCredentials.confirmedAt,
    })
    .from(sessions)
    .innerJoin(users, eq(users.id, sessions.userId))
    .leftJoin(mfaCredentials, eq(mfaCredentials.userId, sessions.userId))
    .where(and(eq(sessions.id, hashSessionToken(token)), gt(sessions.expiresAt, new Date())))
    .limit(1);
  return row ?? null;
}

export type SessionLookup = NonNullable<Awaited<ReturnType<typeof lookupSession>>>;

/** Sessão que ainda espera o código do autenticador não é login. */
export function currentUserFrom(row: SessionLookup | null): CurrentUser | null {
  if (!row || row.mfaPending) return null;
  return { id: row.id, name: row.name, email: row.email, role: row.role, mfaEnabled: row.mfaConfirmedAt !== null };
}

/** A sessão do cookie, memoizada por request (layout e páginas chamam sem duplicar a query). */
const readSession = cache(async () => {
  const token = await readSessionToken();
  return token ? lookupSession(db, token) : null;
});

/** Usuário logado ou null. */
export const getCurrentUser = cache(async (): Promise<CurrentUser | null> => currentUserFrom(await readSession()));

/** Quem já passou da senha e falta o código (tela `/entrar/verificacao`). */
export const getPendingMfaUser = cache(async (): Promise<{ id: string; email: string } | null> => {
  const row = await readSession();
  if (!row?.mfaPending || !row.mfaConfirmedAt) return null;
  return { id: row.id, email: row.email };
});

/**
 * Exige login. Sem sessão → `/entrar`, levando a página de origem (`here`)
 * para voltar a ela depois de entrar — quem ia finalizar a compra volta ao
 * checkout, não cai na conta.
 */
export async function requireUser(here: string): Promise<CurrentUser> {
  const user = await getCurrentUser();
  if (!user) redirect(withReturnPath("/entrar", here));
  return user;
}

/** Admin de verdade: papel admin E segundo fator. Senha sozinha não abre o painel. */
export function isAdmin(user: CurrentUser | null): user is CurrentUser {
  return user?.role === "admin" && user.mfaEnabled;
}

/**
 * Exige admin. Sem login → /entrar, levando a página do painel que foi pedida
 * (o layout não recebe a URL: ela vem do proxy, em `x-pathname`, e
 * `withReturnPath` confere). Cliente logado → /entrar SEM volta: o /entrar
 * manda quem já tem sessão para o destino, e o destino seria o painel de
 * novo — laço. Admin ainda sem autenticador → cadastra primeiro, em
 * /conta/seguranca.
 */
export async function requireAdmin(): Promise<CurrentUser> {
  const user = await getCurrentUser();
  if (!user) redirect(withReturnPath("/entrar", (await headers()).get(PATHNAME_HEADER)));
  if (user.role !== "admin") redirect("/entrar");
  if (!user.mfaEnabled) redirect("/conta/seguranca");
  return user;
}

/** Página do link de "esqueci minha senha": ele ainda vale? Sem token, não. */
export const getPasswordResetLinkValidity = cache(async (token: string | undefined): Promise<boolean> =>
  token ? isPasswordResetLinkValid(token) : false,
);
