/**
 * Runner dos testes: `npm test` (tudo) ou `npm run test:unit` (só o que não
 * precisa de banco).
 *
 * O que ele faz antes de rodar:
 * 1. calcula as URLs dos bancos de teste (`dystopia_test` e o de pagamentos,
 *    `dystopia_payments_test`, derivados do DATABASE_URL de dev — ver
 *    tests/helpers/env.ts);
 * 2. cria os bancos se não existirem e aplica as migrations de cada um;
 * 3. aponta `DATABASE_URL`/`PAYMENTS_DATABASE_URL` para eles, isola as filas do RabbitMQ
 *    num prefixo próprio (`dystopia_test.*`) com filas de espera curtas — o
 *    retry é exercitado de verdade no broker, só que em milissegundos —, e
 *    passa `--import tsx` para os
 *    processos filhos (o node:test roda cada arquivo num processo próprio, e
 *    eles precisam do loader para entender TypeScript e o alias `@/`).
 *
 * Os arquivos de integração rodam em série (`concurrency: 1`): eles
 * compartilham o mesmo banco e limpam as tabelas entre os casos.
 *
 * Duas suítes ao mesmo tempo (duas cópias do repositório no mesmo Postgres e
 * no mesmo RabbitMQ) precisam de banco e filas próprios, ou uma limpa o que a
 * outra está usando: `TEST_DATABASE_URL`, `TEST_PAYMENTS_DATABASE_URL` e
 * `TEST_RABBITMQ_PREFIX` (ex.: `dystopia_test_b`) diferentes em cada uma.
 */

import { readdirSync } from "node:fs";
import path from "node:path";
import { finished } from "node:stream/promises";
import { run } from "node:test";
import { spec } from "node:test/reporters";
import { Pool } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { adminDatabaseUrl, testDatabaseUrl, testPaymentsDatabaseUrl } from "./helpers/env";

const ROOT = path.resolve(import.meta.dirname, "..");
const unitOnly = process.argv.includes("--unit");
/** `npm test -- checkout reconcile`: só os arquivos cujo nome contém um dos termos. */
const filters = process.argv.slice(2).filter((arg) => !arg.startsWith("--"));

function testFiles(dir: string): string[] {
  const absolute = path.join(ROOT, "tests", dir);
  return readdirSync(absolute)
    .filter((file) => file.endsWith(".test.ts"))
    .sort()
    .map((file) => path.join(absolute, file));
}

async function ensureTestDatabases(): Promise<void> {
  await ensureDatabase(testDatabaseUrl(), "drizzle");
  await ensureDatabase(testPaymentsDatabaseUrl(), "drizzle-payments");
}

async function ensureDatabase(url: string, migrationsFolder: string): Promise<void> {
  const name = new URL(url).pathname.replace(/^\//, "");
  const admin = new Pool({ connectionString: adminDatabaseUrl() });

  try {
    const existing = await admin.query("select 1 from pg_database where datname = $1", [name]);
    if (existing.rowCount === 0) {
      // Nome vem do próprio DATABASE_URL (não de entrada de usuário), mas
      // ainda assim só aceitamos identificador simples.
      if (!/^[a-zA-Z0-9_]+$/.test(name)) throw new Error(`Nome de banco inválido: ${name}`);
      await admin.query(`create database "${name}"`);
      console.log(`🗄️  banco de teste criado: ${name}`);
    }
  } finally {
    await admin.end();
  }

  const pool = new Pool({ connectionString: url });
  try {
    await migrate(drizzle(pool), { migrationsFolder: path.join(ROOT, migrationsFolder) });
  } finally {
    await pool.end();
  }
}

/**
 * Prefixo das filas de teste: `dystopia_test`, ou `TEST_RABBITMQ_PREFIX` para
 * rodar duas suítes em paralelo. Os testes esvaziam as filas do prefixo, então
 * ele nunca pode ser o do app (`RABBITMQ_PREFIX` do .env, ou `dystopia`).
 */
function testRabbitPrefix(): string {
  const prefix = process.env.TEST_RABBITMQ_PREFIX || "dystopia_test";
  if (!/^[a-zA-Z0-9_.-]+$/.test(prefix)) throw new Error(`TEST_RABBITMQ_PREFIX inválido: ${prefix}`);
  if (prefix === (process.env.RABBITMQ_PREFIX || "dystopia")) {
    throw new Error(`TEST_RABBITMQ_PREFIX (${prefix}) é o prefixo do app: os testes esvaziariam as filas dele.`);
  }
  return prefix;
}

async function main(): Promise<void> {
  const all = unitOnly ? testFiles("unit") : [...testFiles("unit"), ...testFiles("integration")];
  const files =
    filters.length === 0 ? all : all.filter((file) => filters.some((term) => path.basename(file).includes(term)));

  if (!unitOnly) {
    await ensureTestDatabases();
  }

  process.env.DATABASE_URL = testDatabaseUrl();
  process.env.PAYMENTS_DATABASE_URL = testPaymentsDatabaseUrl();
  // Os testes usam os tokens de teste do provedor simulado (recusar, instável…).
  process.env.ALLOW_CHECKOUT_SIMULATION ??= "1";
  process.env.RABBITMQ_PREFIX = testRabbitPrefix();
  process.env.RABBITMQ_RETRY_TIERS_MS = "50,100,200,400";
  process.env.NODE_OPTIONS = ["--import", "tsx", process.env.NODE_OPTIONS ?? ""].join(" ").trim();
  process.env.LOG_LEVEL = process.env.LOG_LEVEL ?? "error";
  // Chave só de teste para o MFA (o .env de dev pode não ter uma).
  process.env.MFA_ENCRYPTION_KEY ??= Buffer.from("chave-de-teste-do-mfa-32-bytes!!").toString("base64");

  let failures = 0;
  const stream = run({ files, concurrency: 1, timeout: 120_000 });
  stream.on("test:fail", (event) => {
    // Subtestes falhos aparecem junto do arquivo; conta só o que não é suíte.
    if (!event.todo && !event.skip) failures += 1;
  });
  const report = stream.compose(new spec());
  report.pipe(process.stdout);

  // Espera o relatório terminar, não só os testes: o spec imprime o detalhe de
  // cada falha (esperado x recebido) no fim, e sair antes cortava justamente
  // isso — no CI ficava só "✖ nome do teste", sem o porquê.
  await finished(report);
  await new Promise<void>((resolve) => process.stdout.write("", () => resolve()));
  if (failures > 0) {
    console.error(`\n❌ ${failures} teste(s) falharam.`);
    process.exit(1);
  }
  console.log("\n✅ suíte verde.");
  process.exit(0);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
