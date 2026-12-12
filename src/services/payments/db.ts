import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { createLogger } from "@/lib/logger";
import * as schema from "./schema";

/**
 * Conexão com o banco do serviço de pagamentos — só `services/payments` (e
 * quem monta processo: scripts, composição) usa isto.
 *
 * Banco próprio de verdade: apontar para o mesmo banco da loja juntaria de
 * novo as duas outboxes e as duas tabelas `payments` — então é recusado.
 */

const url = process.env.PAYMENTS_DATABASE_URL;
if (!url) {
  throw new Error("PAYMENTS_DATABASE_URL não está definida: pagamentos tem banco próprio. Veja o .env.example.");
}
if (sameDatabase(url, process.env.DATABASE_URL)) {
  throw new Error(
    "PAYMENTS_DATABASE_URL aponta para o mesmo banco da loja (DATABASE_URL): pagamentos precisa de banco próprio.",
  );
}

const pool = new Pool({
  connectionString: url,
  max: Number(process.env.PG_POOL_MAX ?? 10),
  // Banco que não responde (host errado, rede fora) falha em 10 s em vez de
  // segurar o request ou o dreno da fila até o timeout do TCP (minutos). Dá
  // folga para o Neon acordar do scale-to-zero.
  connectionTimeoutMillis: 10_000,
});

const logger = createLogger("payments:db");

// Conexão derrubada pelo servidor (o Neon fecha as conexões ao suspender a
// computação ociosa; um restart, um failover ou a rede também). O `pg` emite
// `error` no CLIENTE mesmo depois de já ter falhado a consulta em andamento, e
// o pool só ouve o cliente enquanto ele está ocioso: emprestado (no meio de
// uma transação), o cliente fica sem ouvinte, e o evento derrubava o
// processo inteiro (o processo de pagamentos). Por isso todo cliente ganha um
// ouvinte próprio ao nascer. A consulta e a transação recebem o erro do mesmo
// jeito, e o pool descarta o cliente quebrado na devolução; a próxima
// consulta abre outro.
pool.on("connect", (client) => {
  client.on("error", (error) => {
    logger.warn("conexão com o banco caiu; o pool descarta e abre outra", { error: error.message });
  });
});
// Ociosa: o mesmo erro chega também aqui, pelo pool. Já foi registrado pelo
// ouvinte do cliente; este só existe porque, sem ouvinte, o pool derruba o
// processo.
pool.on("error", () => {});

export const paymentsDb = drizzle(pool, { schema });

/** Pool do `pg` — exposto só para quem precisa encerrar conexões (scripts, testes). */
export const paymentsPool = pool;

export type PaymentsDatabase = typeof paymentsDb;
export type PaymentsTransaction = Parameters<Parameters<PaymentsDatabase["transaction"]>[0]>[0];
export type PaymentsExecutor = PaymentsDatabase | PaymentsTransaction;

function sameDatabase(a: string, b: string | undefined): boolean {
  if (!b) return false;
  try {
    const left = new URL(a);
    const right = new URL(b);
    return left.host === right.host && left.pathname === right.pathname;
  } catch {
    return false;
  }
}
