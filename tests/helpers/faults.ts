/**
 * Falha de infraestrutura sob encomenda, no Postgres de verdade: um trigger
 * em `products` que derruba as próximas N baixas e/ou devoluções de estoque
 * com um erro do banco — o que uma conexão caindo ou um banco reiniciando
 * fariam no meio de um passo. O contador é uma sequence porque `nextval` não
 * volta com o rollback da transação que falhou (um contador numa tabela
 * voltaria, e a falha se repetiria para sempre).
 *
 * Chame `clearStockFaults()` no `afterEach`: o trigger vale para o banco
 * inteiro, não só para o teste que o criou.
 */

import { sql } from "drizzle-orm";
import { db } from "@/db";

/** Mensagem técnica de propósito: é o tipo de texto que não pode virar motivo para o cliente. */
export const FAULT_MESSAGE = "connect ECONNREFUSED 10.0.0.5:5432";

export async function failStockWrites(counts: { reserve?: number; release?: number }): Promise<void> {
  const reserve = Math.max(0, Math.trunc(counts.reserve ?? 0));
  const release = Math.max(0, Math.trunc(counts.release ?? 0));
  await clearStockFaults();
  await db.execute(
    sql.raw(`
      create sequence test_fault_reserve;
      create sequence test_fault_release;
      create function test_fault_stock() returns trigger language plpgsql as $$
      begin
        if new.stock_quantity < old.stock_quantity then
          if nextval('test_fault_reserve') <= ${reserve} then
            raise exception '${FAULT_MESSAGE}';
          end if;
        elsif new.stock_quantity > old.stock_quantity then
          if nextval('test_fault_release') <= ${release} then
            raise exception '${FAULT_MESSAGE}';
          end if;
        end if;
        return new;
      end $$;
      create trigger test_fault_stock before update on products
        for each row execute function test_fault_stock();
    `),
  );
}

export async function clearStockFaults(): Promise<void> {
  await db.execute(
    sql.raw(`
      drop trigger if exists test_fault_stock on products;
      drop function if exists test_fault_stock();
      drop sequence if exists test_fault_reserve;
      drop sequence if exists test_fault_release;
    `),
  );
}
