"use server";

/**
 * Segurança da conta (`/conta/seguranca`): trocar a senha, sair dos outros
 * aparelhos e o autenticador do admin. O autenticador fica só para admin de propósito: a
 * conta demo de cliente tem senha pública, e qualquer visitante que ligasse
 * MFA nela trancaria todos os outros para fora.
 */

import QRCode from "qrcode";
import { refresh } from "next/cache";
import { redirect } from "next/navigation";
import { confirmMfaEnrollment as enableMfa, limitSecondFactor } from "@/application/mfa";
import { changePassword } from "@/application/password-change";
import { db } from "@/db";
import { retryMessage } from "@/lib/action-limits";
import { getCurrentUser, type CurrentUser } from "@/lib/data/auth";
import { readKnownDeviceToken } from "@/lib/known-device";
import { getRequestIp } from "@/lib/request-ip";
import { parseChangePasswordForm } from "@/lib/validation/account";
import { readSessionToken } from "@/lib/session";
import { PermanentError } from "@/shared/errors";
import { beginEnrollment, regenerateRecoveryCodes, removeAuthenticator } from "@/services/mfa";
import { base32Encode, otpauthUri } from "@/services/mfa/totp";
import { revokeOtherSessions } from "@/services/sessions";

/** Nome que aparece no app autenticador, acima do e-mail. */
const TOTP_ISSUER = "DYSTOPIA";

export type SessionsState = { message?: string } | undefined;

export async function signOutOtherDevices(): Promise<SessionsState> {
  const user = await getCurrentUser();
  const token = await readSessionToken();
  if (!user || !token) redirect("/entrar");
  const removed = await revokeOtherSessions(db, user.id, token);
  // A contagem de sessões da página muda junto.
  refresh();
  return {
    message:
      removed === 0
        ? "Nenhum outro aparelho estava conectado."
        : `${removed} ${removed === 1 ? "sessão encerrada" : "sessões encerradas"}.`,
  };
}

export type ChangePasswordState =
  { done?: string; message?: string; errors?: { current?: string; password?: string; confirm?: string } } | undefined;

export async function changeAccountPassword(
  _prev: ChangePasswordState,
  formData: FormData,
): Promise<ChangePasswordState> {
  const user = await getCurrentUser();
  const token = await readSessionToken();
  if (!user || !token) redirect("/entrar");

  const parsed = parseChangePasswordForm(formData);
  if (!parsed.ok) return { errors: parsed.errors };

  const result = await changePassword({
    userId: user.id,
    email: user.email,
    currentSessionToken: token,
    currentPassword: parsed.values.current,
    newPassword: parsed.values.password,
  });
  if (result.ok) {
    refresh();
    const others =
      result.otherSessionsEnded === 0
        ? "Nenhum outro aparelho estava conectado"
        : `${result.otherSessionsEnded} ${result.otherSessionsEnded === 1 ? "outro aparelho saiu" : "outros aparelhos saíram"}`;
    return { done: `Senha trocada. ${others}; este continua conectado.` };
  }
  switch (result.reason) {
    case "demo-account":
      return { message: "A conta demo não troca de senha: ela está publicada para qualquer visitante entrar." };
    case "limited":
      return { message: retryMessage(result.retryAfterSeconds) };
    case "wrong-password":
      return { errors: { current: "A senha atual não confere." } };
    case "breached":
      return { errors: { password: result.message } };
  }
}

export type MfaStartState = { qrDataUrl: string; manualKey: string } | { message: string } | undefined;
export type MfaConfirmState = { recoveryCodes: string[] } | { message: string } | undefined;

async function requireAdminAccount(): Promise<CurrentUser> {
  const user = await getCurrentUser();
  if (!user || user.role !== "admin") redirect("/entrar");
  return user;
}

/** Conta a tentativa de código no contador desta origem; a mensagem quando passou do limite. */
async function secondFactorLimited(userId: string, code: string): Promise<string | null> {
  const limit = await limitSecondFactor({
    userId,
    code,
    ip: await getRequestIp(),
    deviceToken: await readKnownDeviceToken(),
  });
  return limit.allowed ? null : retryMessage(limit.retryAfterSeconds);
}

/** Gera o segredo e devolve o QR. O segredo em claro só existe nesta resposta. */
export async function startMfaEnrollment(): Promise<MfaStartState> {
  const user = await requireAdminAccount();
  let secret: Buffer;
  try {
    secret = await beginEnrollment(db, user.id);
  } catch (error) {
    if (error instanceof PermanentError) return { message: error.message };
    throw error;
  }
  const uri = otpauthUri({ secret, account: user.email, issuer: TOTP_ISSUER });
  const svg = await QRCode.toString(uri, { type: "svg", margin: 2, errorCorrectionLevel: "M" });
  return {
    qrDataUrl: `data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`,
    manualKey: base32Encode(secret)
      .match(/.{1,4}/g)!
      .join(" "),
  };
}

/**
 * Primeiro código certo liga o MFA. As outras sessões da conta caem: foram
 * abertas só com senha, e a partir de agora senha sozinha não basta.
 */
export async function confirmMfaEnrollment(_prev: MfaConfirmState, formData: FormData): Promise<MfaConfirmState> {
  const user = await requireAdminAccount();
  const token = await readSessionToken();
  if (!token) redirect("/entrar");

  const code = String(formData.get("code") ?? "");
  const limited = await secondFactorLimited(user.id, code);
  if (limited) return { message: limited };

  try {
    const codes = await enableMfa({ userId: user.id, currentSessionToken: token, code });
    if (!codes)
      return { message: "Código não confere. Confira a hora do celular e digite o código que está na tela agora." };
    return { recoveryCodes: codes };
  } catch (error) {
    if (error instanceof PermanentError) return { message: error.message };
    throw error;
  }
}

export type RecoveryCodesState = { recoveryCodes?: string[]; message?: string } | undefined;

/** Códigos de recuperação novos (os antigos param de valer). Pede o código do autenticador. */
export async function newRecoveryCodes(_prev: RecoveryCodesState, formData: FormData): Promise<RecoveryCodesState> {
  const user = await requireAdminAccount();
  const code = String(formData.get("code") ?? "");
  const limited = await secondFactorLimited(user.id, code);
  if (limited) return { message: limited };

  const codes = await regenerateRecoveryCodes(db, user.id, code);
  if (!codes) return { message: "Código inválido ou já usado." };
  return { recoveryCodes: codes };
}

export type ReplaceAuthenticatorState = { message?: string } | undefined;

/** Celular novo: confirma com um fator agora, apaga o autenticador e volta para o cadastro. */
export async function replaceAuthenticator(
  _prev: ReplaceAuthenticatorState,
  formData: FormData,
): Promise<ReplaceAuthenticatorState> {
  const user = await requireAdminAccount();
  const code = String(formData.get("code") ?? "");
  const limited = await secondFactorLimited(user.id, code);
  if (limited) return { message: limited };

  if (!(await removeAuthenticator(db, user.id, code))) {
    return { message: "Código inválido ou já usado." };
  }
  redirect("/conta/seguranca");
}
