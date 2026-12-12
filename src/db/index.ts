import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { createLogger } from "@/lib/logger";
import * as schema from "./schema";

if (!process.env.DATABASE_URL) {
  throw new Error("DATABASE_URL não está definida. Veja o arquivo .env.example.");
}

// Em serverless (Vercel) cada instância da função tem o próprio pool; com o
// padrão do `pg` (10) poucas instâncias já estouram o limite de conexões do
// Postgres. Lá use PG_POOL_MAX baixo; worker e dev ficam com o padrão.
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  max: Number(process.env.PG_POOL_MAX ?? 10),
  // Banco que não responde (host errado, rede fora) falha em 10 s em vez de
  // segurar o request ou o dreno da fila até o timeout do TCP (minutos). Dá
  // folga para o Neon acordar do scale-to-zero.
  connectionTimeoutMillis: 10_000,
});

const logger = createLogger("db");

// Conexão derrubada pelo servidor (o Neon fecha as conexões ao suspender a
// computação ociosa; um restart, um failover ou a rede também). O `pg` emite
// `error` no CLIENTE mesmo depois de já ter falhado a consulta em andamento, e
// o pool só ouve o cliente enquanto ele está ocioso: emprestado (no meio de
// uma transação), o cliente fica sem ouvinte, e o evento derrubava o
// processo inteiro (worker ou instância da função). Por isso todo cliente ganha um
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

export const db = drizzle(pool, { schema });

/** Pool do `pg` — exposto só para quem precisa encerrar conexões (scripts, testes). */
export const pgPool = pool;

export type Database = typeof db;

/** Transação do Drizzle (o `tx` de `db.transaction(async (tx) => ...)`). */
export type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

/**
 * "Quem executa a query": o pool ou uma transação. Os serviços recebem isso
 * em vez de importar `db` direto — é o que permite compor vários serviços
 * num único passo transacional da saga (e testar com rollback).
 */
export type Executor = Database | Transaction;
