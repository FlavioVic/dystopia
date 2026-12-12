/**
 * Trocar a senha estando logado (`/conta/seguranca`): o efeito da troca pelo
 * link, menos derrubar quem está trocando — e só com a senha atual.
 */

import assert from "node:assert/strict";
import { after, beforeEach, describe, it } from "node:test";
import { eq } from "drizzle-orm";
import { db } from "@/db";
import { sessions } from "@/db/schema";
import { changePassword, PASSWORD_CHANGE_LIMIT } from "@/application/password-change";
import { isPasswordResetLinkValid } from "@/application/password-reset";
import { DEMO_ACCOUNT_EMAIL } from "@/lib/site";
import { registerAccount, verifyCredentials } from "@/services/accounts";
import { findKnownDevice, rememberDevice } from "@/services/known-devices";
import { createPasswordReset } from "@/services/password-resets";
import { createSession, hashSessionToken } from "@/services/sessions";
import { closeDatabase, resetDatabase } from "../helpers/db";

beforeEach(resetDatabase);
after(closeDatabase);

const EMAIL = "ana@exemplo.dev";
const OLD_PASSWORD = "senha-antiga-1";
const NEW_PASSWORD = "senha-nova-123";

/** Nos testes a senha nova nunca vai ao Pwned Passwords. */
const notBreached = { checkNewPassword: async () => null };

async function loggedIn(email = EMAIL) {
  const userId = (await registerAccount(db, { name: "Ana", email, password: OLD_PASSWORD })).id;
  const { token } = await createSession(db, { userId, mfaPending: false });
  return { userId, email, currentSessionToken: token };
}

describe("trocar a senha logado", () => {
  it("troca a senha, mantém esta sessão, derruba as outras, esquece os aparelhos e anula os links", async () => {
    const me = await loggedIn();
    await createSession(db, { userId: me.userId, mfaPending: false });
    await createSession(db, { userId: me.userId, mfaPending: false });
    const device = await rememberDevice(db, { userId: me.userId });
    const link = await createPasswordReset(db, me.userId);

    const result = await changePassword(
      { ...me, currentPassword: OLD_PASSWORD, newPassword: NEW_PASSWORD },
      notBreached,
    );
    assert.deepEqual(result, { ok: true, otherSessionsEnded: 2 });

    assert.equal((await verifyCredentials(db, { email: EMAIL, password: NEW_PASSWORD }))?.id, me.userId);
    assert.equal(await verifyCredentials(db, { email: EMAIL, password: OLD_PASSWORD }), null);
    const left = await db.select().from(sessions).where(eq(sessions.userId, me.userId));
    assert.deepEqual(
      left.map((session) => session.id),
      [hashSessionToken(me.currentSessionToken)],
      "só a sessão de quem trocou fica",
    );
    assert.equal(await findKnownDevice(db, device.token), null, "aparelho conhecido de antes não vale mais");
    assert.equal(await isPasswordResetLinkValid(link.token), false, "link pedido antes não troca a senha de novo");
  });

  it("senha atual errada não muda nada, e as tentativas têm teto por conta (nem a certa passa depois)", async () => {
    const me = await loggedIn();
    await createSession(db, { userId: me.userId, mfaPending: false });

    for (let attempt = 0; attempt < PASSWORD_CHANGE_LIMIT.limit; attempt++) {
      const wrong = await changePassword(
        { ...me, currentPassword: `chute-${attempt}`, newPassword: NEW_PASSWORD },
        notBreached,
      );
      assert.deepEqual(wrong, { ok: false, reason: "wrong-password" });
    }
    const blocked = await changePassword(
      { ...me, currentPassword: OLD_PASSWORD, newPassword: NEW_PASSWORD },
      notBreached,
    );
    assert.equal(blocked.ok, false);
    assert.equal(!blocked.ok && blocked.reason, "limited");
    assert.ok(!blocked.ok && blocked.reason === "limited" && blocked.retryAfterSeconds > 0);

    assert.equal((await verifyCredentials(db, { email: EMAIL, password: OLD_PASSWORD }))?.id, me.userId);
    assert.equal((await db.select().from(sessions).where(eq(sessions.userId, me.userId))).length, 2, "ninguém saiu");

    // O teto é da conta: a de outra pessoa troca normalmente.
    const bia = await loggedIn("bia@exemplo.dev");
    assert.equal(
      (await changePassword({ ...bia, currentPassword: OLD_PASSWORD, newPassword: NEW_PASSWORD }, notBreached)).ok,
      true,
    );
  });

  it("senha nova vazada não troca, e só é conferida depois da senha atual certa", async () => {
    const me = await loggedIn();
    const checked: string[] = [];
    const breached = {
      checkNewPassword: async (password: string) => {
        checked.push(password);
        return "Essa senha já apareceu em vazamentos.";
      },
    };

    const wrong = await changePassword({ ...me, currentPassword: "chute", newPassword: "123456789" }, breached);
    assert.deepEqual(wrong, { ok: false, reason: "wrong-password" });
    assert.deepEqual(checked, [], "sem a senha atual, a sessão não vira consulta ao Pwned Passwords");

    const result = await changePassword({ ...me, currentPassword: OLD_PASSWORD, newPassword: "123456789" }, breached);
    assert.deepEqual(result, { ok: false, reason: "breached", message: "Essa senha já apareceu em vazamentos." });
    assert.deepEqual(checked, ["123456789"]);
    assert.equal((await verifyCredentials(db, { email: EMAIL, password: OLD_PASSWORD }))?.id, me.userId);
  });

  it("a conta demo não troca de senha (ela está publicada) e nem gasta tentativa", async () => {
    const demo = await loggedIn(DEMO_ACCOUNT_EMAIL);
    const result = await changePassword(
      { ...demo, currentPassword: OLD_PASSWORD, newPassword: NEW_PASSWORD },
      notBreached,
    );
    assert.deepEqual(result, { ok: false, reason: "demo-account" });
    assert.equal((await verifyCredentials(db, { email: DEMO_ACCOUNT_EMAIL, password: OLD_PASSWORD }))?.id, demo.userId);
  });
});
