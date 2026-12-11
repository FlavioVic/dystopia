import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

/**
 * Migration destrutiva só com marcador explícito.
 *
 * Rollback de deploy (Vercel → Instant Rollback) volta o código, não o banco.
 * Por isso a regra do docs/RECUPERACAO.md: migration é aditiva, e o código
 * anterior continua funcionando com o schema novo. Apagar tabela ou coluna,
 * renomear, mudar tipo de coluna ou apagar linhas quebra essa garantia (ou
 * perde dado que só volta por backup), então só passa quando quem escreveu
 * deixa o motivo no próprio arquivo, à vista de quem revisa:
 *
 *   -- destrutiva: a coluna X saiu do código no PR #N; nada mais lê ela
 *
 * O marcador vale para o arquivo inteiro: quem revisa lê o arquivo todo.
 */

const ROOT = path.resolve(import.meta.dirname, "../..");
const FOLDERS = ["drizzle", "drizzle-payments"];

/**
 * Anteriores a esta regra, já aplicadas em produção. Migration aplicada não
 * se edita (o histórico do banco guarda o hash dela), então ficam aqui, com o
 * motivo de cada uma. Lista fechada: nada entra nela daqui em diante.
 */
const APPLIED_BEFORE_THE_RULE: Record<string, string> = {
  "drizzle/0006_blue_the_captain.sql":
    "a fila saiu da tabela `jobs` para o RabbitMQ (pendentes copiados para a outbox)",
  "drizzle/0007_spooky_frog_thor.sql": "itens repetidos do carrinho somados numa linha antes do índice único",
  "drizzle/0015_far_hedge_knight.sql": "`payments` foi para o banco próprio, com as contagens conferidas antes",
  "drizzle/0018_late_pixie.sql": "teto de tamanho nas colunas de texto (text → varchar)",
  "drizzle/0019_wet_sandman.sql": "teto de tamanho no SKU da variante (text → varchar)",
};

const DESTRUCTIVE: Array<[RegExp, string]> = [
  [/\bDROP\s+TABLE\b/i, "DROP TABLE"],
  [/\bDROP\s+COLUMN\b/i, "DROP COLUMN"],
  [/\bDROP\s+(?:TYPE|SCHEMA)\b/i, "DROP TYPE/SCHEMA"],
  [/\bRENAME\b/i, "RENAME"],
  [/\bALTER\s+COLUMN\s+(?:"[^"]+"|\w+)\s+(?:SET\s+DATA\s+)?TYPE\b/i, "ALTER COLUMN … TYPE"],
  [/\bTRUNCATE\b/i, "TRUNCATE"],
  [/\bDELETE\s+FROM\b/i, "DELETE FROM"],
];

// O motivo tem que estar na mesma linha (`[ \t]`, não `\s`, que pularia para a próxima).
const MARKER = /^[ \t]*--[ \t]*destrutiva:[ \t]*\S.*$/im;

/** O que a migration faz de destrutivo, ignorando comentários. */
function destructiveStatements(sql: string): string[] {
  const code = sql
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .split("\n")
    .map((line) => line.replace(/--.*$/, ""))
    .join("\n");
  return DESTRUCTIVE.filter(([pattern]) => pattern.test(code)).map(([, name]) => name);
}

function migrations(): Array<{ file: string; sql: string }> {
  return FOLDERS.flatMap((folder) =>
    readdirSync(path.join(ROOT, folder))
      .filter((file) => file.endsWith(".sql"))
      .sort()
      .map((file) => ({
        file: `${folder}/${file}`,
        sql: readFileSync(path.join(ROOT, folder, file), "utf-8"),
      })),
  );
}

describe("migrations destrutivas", () => {
  it("toda migration destrutiva traz `-- destrutiva: <motivo>` (ou é anterior à regra)", () => {
    const unmarked = migrations()
      .filter(({ file }) => !(file in APPLIED_BEFORE_THE_RULE))
      .map(({ file, sql }) => ({ file, found: destructiveStatements(sql), marked: MARKER.test(sql) }))
      .filter(({ found, marked }) => found.length > 0 && !marked);
    assert.deepEqual(
      unmarked.map(({ file, found }) => `${file}: ${found.join(", ")}`),
      [],
      "migration destrutiva sem marcador. Prefira a versão aditiva (ver docs/RECUPERACAO.md › 1); " +
        "se precisa mesmo, explique no arquivo com `-- destrutiva: <motivo>`",
    );
  });

  it("a lista das antigas não tem sobra: cada uma existe e é mesmo destrutiva", () => {
    const byFile = new Map(migrations().map(({ file, sql }) => [file, sql]));
    for (const file of Object.keys(APPLIED_BEFORE_THE_RULE)) {
      const sql = byFile.get(file);
      assert.ok(sql !== undefined, `${file} não existe mais — tire da lista`);
      assert.notDeepEqual(destructiveStatements(sql), [], `${file} não é destrutiva — tire da lista`);
    }
  });

  it("o detector ignora comentário e exige motivo no marcador", () => {
    assert.deepEqual(destructiveStatements('ALTER TABLE "a" ADD COLUMN "b" text;'), []);
    assert.deepEqual(destructiveStatements("-- antes havia um DROP TABLE aqui\nSELECT 1;"), []);
    assert.deepEqual(destructiveStatements('ALTER TABLE "a" DROP COLUMN "b";'), ["DROP COLUMN"]);
    assert.deepEqual(destructiveStatements('ALTER TABLE "a" RENAME COLUMN "b" TO "c";'), ["RENAME"]);
    assert.deepEqual(destructiveStatements('ALTER TABLE "a" ALTER COLUMN "b" SET DATA TYPE integer;'), [
      "ALTER COLUMN … TYPE",
    ]);
    assert.ok(MARKER.test("-- destrutiva: coluna sem uso desde o PR #90\nALTER TABLE a DROP COLUMN b;"));
    assert.ok(!MARKER.test("-- destrutiva:\nALTER TABLE a DROP COLUMN b;"), "marcador sem motivo não vale");
  });
});
