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

// Conexão OCIOSA do pool derrubada pelo servidor (o Neon fecha as conexões ao
// suspender a computação ociosa; um restart ou failover também): o `pg` avisa
// pelo evento `error` do pool e já descarta o cliente, e a próxima consulta
// abre outro. Sem ouvinte, esse evento derruba o processo inteiro (worker ou
// instância da função) por causa de uma conexão que ninguém estava usando.
pool.on("error", (error) => {
  logger.warn("conexão ociosa com o banco caiu; o pool abre outra na próxima consulta", {
    error: error.message,
  });
});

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
