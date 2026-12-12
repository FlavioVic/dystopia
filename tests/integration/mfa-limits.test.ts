/**
 * Limite do código do autenticador, contado por origem. Quem tem só a senha
 * do admin chegava à tela do código e errava de propósito: o contador da
 * conta enchia e o dono ficava 24 h sem entrar. Agora o ataque tranca a
 * conta para os navegadores desconhecidos (o mesmo teto de chutes de antes),
 * mas não o navegador onde o dono já passou pelo código, nem o código de
 * recuperação (80 bits: conta por IP).
 */

import assert from "node:assert/strict";
import { after, beforeEach, describe, it } from "node:test";
import { like, sql } from "drizzle-orm";
import { db } from "@/db";
import { rateLimits, users } from "@/db/schema";
import { limitSecondFactor, MFA_LIMITS } from "@/application/mfa";
import { rememberDevice } from "@/services/known-devices";
import { beginEnrollment, confirmEnrollment, verifySecondFactor } from "@/services/mfa";
import { totp } from "@/services/mfa/totp";
import { closeDatabase, resetDatabase } from "../helpers/db";

beforeEach(resetDatabase);
after(closeDatabase);

const WRONG = "000000";
const RECOVERY_GUESS = "AAAA-BBBB-CCCC-DDDD";

let ipCounter = 0;
/** Um IP novo por tentativa: quem tem a senha troca de IP à vontade. */
function freshIp(): string {
  ipCounter += 1;
  return `10.${(ipCounter >> 16) & 255}.${(ipCounter >> 8) & 255}.${ipCounter & 255}`;
}

async function createAdmin(email = "admin@exemplo.dev"): Promise<string> {
  const [user] = await db
    .insert(users)
    .values({ name: "Admin", email, passwordHash: "x", role: "admin" })
    .returning({ id: users.id });
  return user.id;
}

/** Navegador onde o dono já entrou COM o código (o cookie `known_device` dele). */
async function ownerBrowser(userId: string): Promise<string> {
  return (await rememberDevice(db, { userId, secondFactor: true })).token;
}

/**
 * Um dia de ataque de quem só tem a senha: chutes de navegadores e IPs novos,
 * em rajadas que esperam a janela curta vencer, até a diária encher.
 */
async function lockTheAccount(userId: string): Promise<void> {
  const rounds = MFA_LIMITS.daily.limit / MFA_LIMITS.burst.limit;
  for (let round = 0; round < rounds; round++) {
    for (let i = 0; i < MFA_LIMITS.burst.limit; i++) {
      assert.equal((await limitSecondFactor({ userId, code: WRONG, ip: freshIp() })).allowed, true);
    }
    // O tempo corre 16 minutos: a janela curta vence, a diária não.
    await db
      .update(rateLimits)
      .set({ windowStartedAt: sql`${rateLimits.windowStartedAt} - interval '16 minutes'` })
      .where(like(rateLimits.key, "mfa%"));
  }
  const locked = await limitSecondFactor({ userId, code: WRONG, ip: freshIp() });
  assert.ok(!locked.allowed && locked.scope === "account", "a conta trancou para quem não é conhecido");
  assert.ok(locked.retryAfterSeconds > 60 * 60, "pela janela do dia");
}

describe("MFA: limite de tentativas por origem", () => {
  it("quem só tem a senha tranca o código nos navegadores desconhecidos, não no do dono", async () => {
    const userId = await createAdmin();
    const owner = await ownerBrowser(userId);
    await lockTheAccount(userId);

    assert.deepEqual(await limitSecondFactor({ userId, code: WRONG, ip: freshIp(), deviceToken: owner }), {
      allowed: true,
    });
  });

  it("navegador conhecido só pela senha (ou pelo link de redefinição), ou de outra conta, não escapa da trava", async () => {
    const userId = await createAdmin();
    const otherId = await createAdmin("outro@exemplo.dev");
    // Aparelho conhecido sem a marca do código (login só com senha, ou link).
    const unmarked = (await rememberDevice(db, { userId })).token;
    const otherAccount = await ownerBrowser(otherId);
    await lockTheAccount(userId);

    for (const deviceToken of [unmarked, otherAccount, "inventado"]) {
      const result = await limitSecondFactor({ userId, code: WRONG, ip: freshIp(), deviceToken });
      assert.ok(!result.allowed && result.scope === "account", `cookie ${deviceToken.slice(0, 8)}… não livra`);
    }
  });

  it("o navegador do dono tem limite próprio (o dono errando o próprio código), sem gastar o da conta", async () => {
    const userId = await createAdmin();
    const owner = await ownerBrowser(userId);
    for (let i = 0; i < MFA_LIMITS.burst.limit; i++) {
      assert.equal((await limitSecondFactor({ userId, code: WRONG, ip: freshIp(), deviceToken: owner })).allowed, true);
    }

    const blocked = await limitSecondFactor({ userId, code: WRONG, ip: freshIp(), deviceToken: owner });
    assert.ok(!blocked.allowed && blocked.scope === "device");
    assert.equal((await limitSecondFactor({ userId, code: WRONG, ip: freshIp() })).allowed, true);
  });

  it("código de recuperação entra durante a trava da conta: 80 bits, contado por IP", async () => {
    const userId = await createAdmin();
    await lockTheAccount(userId);

    const ip = freshIp();
    for (let i = 0; i < MFA_LIMITS.recovery.limit; i++) {
      assert.equal((await limitSecondFactor({ userId, code: RECOVERY_GUESS, ip })).allowed, true);
    }
    const blocked = await limitSecondFactor({ userId, code: RECOVERY_GUESS, ip });
    assert.ok(!blocked.allowed && blocked.scope === "recovery", "o mesmo IP esbarra no limite dele");
    assert.equal((await limitSecondFactor({ userId, code: RECOVERY_GUESS, ip: freshIp() })).allowed, true);
  });

  it("código do autenticador disfarçado de recuperação não escapa do limite da conta: não entra", async () => {
    const userId = await createAdmin();
    const secret = await beginEnrollment(db, userId);
    const enrolledAt = new Date(Date.now() - 5 * 60_000);
    assert.ok(await confirmEnrollment(db, userId, totp(secret, enrolledAt), enrolledAt));
    await lockTheAccount(userId);

    const code = totp(secret);
    const disguised = `${code.slice(0, 3)}-${code.slice(3)}`;
    assert.equal((await limitSecondFactor({ userId, code: disguised, ip: freshIp() })).allowed, true);
    assert.equal(await verifySecondFactor(db, userId, disguised), null, "fora do formato, não vale como código");

    const spaced = `${code.slice(0, 3)} ${code.slice(3)}`;
    const result = await limitSecondFactor({ userId, code: spaced, ip: freshIp() });
    assert.ok(!result.allowed && result.scope === "account", "com espaço, é código do autenticador");
  });
});
