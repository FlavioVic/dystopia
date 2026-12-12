/**
 * O banco derruba uma conexão OCIOSA do pool: o Neon faz isso ao suspender a
 * computação ociosa, e um restart ou failover também. O processo tem que seguir
 * de pé, e a próxima consulta, funcionar.
 *
 * Sem ouvinte de `error` no pool, o `pg` emite o erro sem ninguém para pegar e o
 * processo cai — aqui, o próprio processo do teste. Por isso o teste não
 * pendura ouvinte nenhum: só espera o pool descartar o cliente derrubado.
 */

import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { sql } from "drizzle-orm";
import { Client, type Pool } from "pg";
import { db, pgPool } from "@/db";
import { paymentsDb, paymentsPool } from "@/services/payments/db";
import { closeDatabase } from "../helpers/db";

after(closeDatabase);

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Usa uma conexão do pool e a devolve: ela fica ociosa. Devolve o pid dela no servidor. */
async function idleConnectionPid(pool: Pool): Promise<number> {
  const client = await pool.connect();
  try {
    const { rows } = await client.query<{ pid: number }>("select pg_backend_pid() as pid");
    return rows[0].pid;
  } finally {
    client.release();
  }
}

/** Derruba a conexão por fora, como o servidor faria. */
async function terminateFromOutside(connectionString: string, pid: number): Promise<void> {
  const admin = new Client({ connectionString });
  await admin.connect();
  try {
    const { rows } = await admin.query<{ ok: boolean }>("select pg_terminate_backend($1) as ok", [pid]);
    assert.equal(rows[0].ok, true, "a conexão foi derrubada");
  } finally {
    await admin.end();
  }
}

async function survivesDroppedIdleConnection(pool: Pool, connectionString: string, query: () => Promise<unknown>) {
  const pid = await idleConnectionPid(pool);
  const before = pool.totalCount;
  assert.ok(before >= 1);

  await terminateFromOutside(connectionString, pid);
  const deadline = Date.now() + 5_000;
  while (pool.totalCount >= before && Date.now() < deadline) await sleep(20);
  assert.equal(pool.totalCount, before - 1, "o pool descartou a conexão derrubada (e o processo segue de pé)");

  await query();
  const fresh = await idleConnectionPid(pool);
  assert.notEqual(fresh, pid, "a consulta seguinte usou uma conexão nova");
}

describe("pool do banco — conexão ociosa derrubada pelo servidor", () => {
  it("loja: o processo segue de pé e a próxima consulta funciona", async () => {
    await survivesDroppedIdleConnection(pgPool, process.env.DATABASE_URL!, () => db.execute(sql`select 1`));
  });

  it("pagamentos: o processo segue de pé e a próxima consulta funciona", async () => {
    await survivesDroppedIdleConnection(paymentsPool, process.env.PAYMENTS_DATABASE_URL!, () =>
      paymentsDb.execute(sql`select 1`),
    );
  });
});
