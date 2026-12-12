/**
 * Banco do serviço de pagamentos — separado do banco da loja
 * (`PAYMENTS_DATABASE_URL`, com migrations próprias em `drizzle-payments/`).
 *
 * Nada aqui aponta para tabela da loja: o pedido é só um id (`order_id`), sem
 * chave estrangeira — ele mora em outro banco. Quem precisa saber da cobrança
 * pergunta por mensagem (contract.ts); o pedido guarda o resumo que veio na
 * resposta.
 *
 * Imports relativos (não `@/`): o drizzle-kit carrega este arquivo sem o
 * alias do tsconfig.
 */

import { boolean, index, integer, pgEnum, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { PAYMENT_METHODS } from "./contract";

// Caixa de saída do próprio banco: a resposta de uma cobrança commita junto
// com ela, aqui, e o relay deste processo publica.
export { outbox } from "../../db/outbox";

export const paymentMethodEnum = pgEnum("payment_method", PAYMENT_METHODS);

export const paymentStatusEnum = pgEnum("payment_status", ["pending", "authorized", "paid", "failed", "refunded"]);

export const payments = pgTable(
  "payments",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    // Id do pedido na loja — referência por valor, não chave estrangeira.
    orderId: uuid("order_id").notNull(),
    provider: text("provider").notNull(), // "stripe", "simulado"...
    method: paymentMethodEnum("method").notNull(),
    status: paymentStatusEnum("status").notNull().default("pending"),
    amountCents: integer("amount_cents").notNull(),
    transactionId: text("transaction_id"),
    // Chave de idempotência enviada ao provedor: reprocessar o comando de
    // cobrança não cria uma segunda cobrança (unique index abaixo).
    idempotencyKey: text("idempotency_key"),
    // A cobrança nasce `pending` ANTES de o provedor ser chamado (commit
    // próprio). Enquanto `claimed_until` não passou, uma tentativa está
    // falando com o provedor: outra cópia do comando que chegue nesse
    // meio-tempo não chama de novo — tenta mais tarde.
    claimedUntil: timestamp("claimed_until", { withTimezone: true }),
    // Alguma tentativa terminou sem saber se o provedor cobrou (timeout, 5xx,
    // 409 de chave em uso, processo que morreu no meio, PaymentIntent
    // processando). Daí em diante, esgotar as tentativas NÃO vira recusa: só
    // quem sabe o resultado (o provedor, pela consulta) decide.
    outcomeUnknown: boolean("outcome_unknown").notNull().default(false),
    // Recusa definitiva (`failed`): o código e a mensagem que a resposta
    // levou, para um comando repetido e a consulta de status responderem igual.
    failureCode: text("failure_code"),
    failureMessage: text("failure_message"),
    paidAt: timestamp("paid_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("payments_order_id_idx").on(table.orderId),
    uniqueIndex("payments_idempotency_key_unique_idx").on(table.idempotencyKey),
  ],
);
