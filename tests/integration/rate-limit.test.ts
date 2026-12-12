/**
 * Limite de tentativas: contagem por janela, chaves independentes, janela
 * vencida e — o motivo de morar no banco — concorrência sem perder contagem.
 */

import assert from "node:assert/strict";
import { after, beforeEach, describe, it } from "node:test";
import { eq, sql } from "drizzle-orm";
import { db } from "@/db";
import { rateLimits } from "@/db/schema";
import { ACTION_LIMITS, limitAction, retryMessage } from "@/lib/action-limits";
import { consumeRateLimit, peekRateLimit, pruneRateLimits, refundRateLimits } from "@/services/rate-limit";
import { closeDatabase, resetDatabase } from "../helpers/db";

const RULE = { limit: 3, windowSeconds: 60 };

/** Empurra a janela da chave para o passado, como se o tempo tivesse corrido. */
async function ageWindow(key: string, seconds: number): Promise<void> {
  await db
    .update(rateLimits)
    .set({ windowStartedAt: sql`now() - make_interval(secs => ${seconds})` })
    .where(eq(rateLimits.key, key));
}

describe("limite de tentativas", () => {
  beforeEach(resetDatabase);
  after(closeDatabase);

  it("deixa passar até o limite e barra a partir daí, dizendo quanto falta", async () => {
    const results = [];
    for (let i = 0; i < 4; i++) results.push(await consumeRateLimit(db, "login:ip:1.1.1.1", RULE));

    assert.deepEqual(
      results.slice(0, 3).map((r) => r.allowed),
      [true, true, true],
    );
    assert.equal(results[3].allowed, false);
    assert.ok(results[3].retryAfterSeconds > 0 && results[3].retryAfterSeconds <= 60);
  });

  it("cada chave tem o próprio contador", async () => {
    for (let i = 0; i < 3; i++) await consumeRateLimit(db, "login:ip:1.1.1.1", RULE);

    assert.equal((await consumeRateLimit(db, "login:ip:1.1.1.1", RULE)).allowed, false);
    assert.equal((await consumeRateLimit(db, "login:ip:2.2.2.2", RULE)).allowed, true);
    assert.equal((await consumeRateLimit(db, "signup:ip:1.1.1.1", RULE)).allowed, true);
  });

  it("janela vencida recomeça a contagem do zero", async () => {
    for (let i = 0; i < 4; i++) await consumeRateLimit(db, "login:ip:1.1.1.1", RULE);
    await ageWindow("login:ip:1.1.1.1", 61);

    assert.deepEqual(await consumeRateLimit(db, "login:ip:1.1.1.1", RULE), {
      allowed: true,
      retryAfterSeconds: 0,
    });
    const [row] = await db.select().from(rateLimits).where(eq(rateLimits.key, "login:ip:1.1.1.1"));
    assert.equal(row.hits, 1);
  });

  it("tentativas simultâneas não se perdem (exatamente `limit` passam)", async () => {
    const results = await Promise.all(Array.from({ length: 10 }, () => consumeRateLimit(db, "login:ip:9.9.9.9", RULE)));

    assert.equal(results.filter((r) => r.allowed).length, RULE.limit);
    const [row] = await db.select().from(rateLimits).where(eq(rateLimits.key, "login:ip:9.9.9.9"));
    assert.equal(row.hits, 10);
  });

  it("ler o contador não gasta tentativa; sem janela aberta, não há o que ler", async () => {
    assert.equal(await peekRateLimit(db, "teto", RULE), null, "nunca usada");
    for (let i = 0; i < 2; i++) await consumeRateLimit(db, "teto", RULE);

    const usage = await peekRateLimit(db, "teto", RULE);
    assert.equal(usage?.hits, 2);
    assert.ok(usage && usage.resetsInSeconds > 0 && usage.resetsInSeconds <= 60);
    assert.equal((await peekRateLimit(db, "teto", RULE))?.hits, 2, "ler de novo não conta");

    await ageWindow("teto", 61);
    assert.equal(await peekRateLimit(db, "teto", RULE), null, "janela vencida");
  });

  it("devolver a vaga desconta uma tentativa, sem passar de zero", async () => {
    for (let i = 0; i < 3; i++) await consumeRateLimit(db, "a", RULE);
    await refundRateLimits(db, ["a", "nao-existe"]);
    assert.equal((await db.select().from(rateLimits).where(eq(rateLimits.key, "a")))[0].hits, 2);

    await consumeRateLimit(db, "b", RULE);
    await refundRateLimits(db, ["b"]);
    await refundRateLimits(db, ["b"]);
    assert.equal((await db.select().from(rateLimits).where(eq(rateLimits.key, "b")))[0].hits, 0);
  });

  it("mensagem de espera: minutos na janela curta, horas na de um dia", () => {
    assert.equal(retryMessage(60), "Muitas tentativas. Tente de novo em 1 minuto.");
    assert.equal(retryMessage(14 * 60 + 1), "Muitas tentativas. Tente de novo em 15 minutos.");
    assert.equal(retryMessage(23 * 60 * 60 + 5), "Muitas tentativas. Tente de novo em 24 horas.");
  });

  it("a faxina apaga só janelas velhas", async () => {
    await consumeRateLimit(db, "velha", RULE);
    await consumeRateLimit(db, "nova", RULE);
    await ageWindow("velha", 7_200);

    assert.equal(await pruneRateLimits(db, 3_600), 1);
    const keys = (await db.select().from(rateLimits)).map((r) => r.key);
    assert.deepEqual(keys, ["nova"]);
  });

  it("ações da loja: pedido barra no limite por usuário, com mensagem para a pessoa, sem afetar outra conta", async () => {
    const { limit } = ACTION_LIMITS.checkout;
    for (let i = 0; i < limit; i++) assert.equal(await limitAction("checkout", "user:a"), null);

    assert.match(
      (await limitAction("checkout", "user:a")) ?? "",
      /^Muitas tentativas\. Tente de novo em \d+ minutos?\.$/,
    );
    assert.equal(await limitAction("checkout", "user:b"), null);
    assert.equal(await limitAction("cart", "user:a"), null, "cada ação tem o próprio contador");
  });
});
