/**
 * Serviço de pagamento — responsabilidade única: autorizar, estornar e dizer
 * o que aconteceu com uma cobrança (uma por vez, ou o extrato). Os dados são dele (banco próprio,
 * `./db.ts`); quem está de fora só vê o que as respostas do contrato trazem.
 *
 * Idempotência em duas camadas:
 * 1. a cobrança é registrada (`pending`, `payments.idempotency_key` com
 *    unique index) ANTES de o provedor ser chamado, num commit próprio; quem
 *    registra segura a cobrança por um prazo (`claimed_until`), e outra cópia
 *    do comando que chegue nesse meio-tempo não chama o provedor — tenta mais
 *    tarde e responde o que a primeira decidiu;
 * 2. o provedor recebe a mesma chave e devolve a mesma transação.
 *
 * Resultado desconhecido nunca vira recusa: provedor processando, outra
 * tentativa em andamento, timeout, 5xx, processo que morreu no meio — a
 * cobrança fica `pending` (marcada `outcome_unknown`) e quem pediu espera e
 * pergunta o status. Só é recusa o que o provedor recusou, ou tentativas
 * esgotadas em que é CERTO que nada foi cobrado (`notCharged`).
 */

import { and, asc, eq, gt, gte, inArray, isNull, lt, or, sql } from "drizzle-orm";
import { createLogger } from "@/lib/logger";
import { AppError, errorCode, errorMessage, isRetryable, PermanentError, RetryableError } from "@/shared/errors";
import {
  LEDGER_MAX_PAGE,
  type AuthorizeReply,
  type LedgerCommand,
  type LedgerReply,
  type PaymentMethod,
  type StatusReply,
} from "./contract";
import type { PaymentsDatabase, PaymentsExecutor, PaymentsTransaction } from "./db";
import { charge, lookup, PROVIDER, providerFor, reverse, type ChargeResult, type GatewayDeps } from "./gateway";
import { payments } from "./schema";

const logger = createLogger("payments");

export type AuthorizeInput = {
  orderId: string;
  method: PaymentMethod;
  amountCents: number;
  idempotencyKey: string;
  attempt?: number;
  /** Token do meio de pagamento (`pm_…` do Stripe ou token de teste). Ausente = provedor simulado. */
  paymentToken?: string;
};

type PaymentRow = typeof payments.$inferSelect;

/**
 * Quanto tempo uma tentativa segura a cobrança: folga larga sobre o timeout
 * do provedor (15 s). Processo que morre no meio libera sozinho, por prazo.
 */
export const CHARGE_CLAIM_SECONDS = 60;

/** Código do erro de "outra tentativa desta cobrança está no provedor agora". */
export const PAYMENT_IN_PROGRESS = "payment_in_progress";

/** Resultado definitivo da cobrança — o que a resposta leva para quem pediu. */
export type AuthorizeOutcome = { ok: true; reply: AuthorizeReply } | { ok: false; code: string; message: string };

export type AuthorizeOptions = {
  /**
   * Grava a resposta para quem pediu, na MESMA transação que grava o
   * resultado da cobrança (outbox): não existe cobrança sem aviso.
   */
  respond: (tx: PaymentsTransaction, outcome: AuthorizeOutcome) => Promise<void>;
  /**
   * Última tentativa do comando: erro transitório vira recusa (`failed`) só
   * se é certo que nenhuma tentativa cobrou. Com o resultado desconhecido, a
   * cobrança fica `pending` e o erro sobe (DLQ): quem decide é a consulta.
   */
  finalAttempt?: boolean;
  deps?: GatewayDeps | undefined;
};

/** O que a resposta leva: o resumo que o pedido guarda do lado dele. */
function summary(row: PaymentRow): AuthorizeReply {
  return {
    paymentId: row.id,
    transactionId: row.transactionId ?? "",
    provider: row.provider,
    method: row.method,
    amountCents: row.amountCents,
    paidAt: (row.paidAt ?? row.createdAt).toISOString(),
  };
}

/** Resultado guardado de uma cobrança já decidida; `null` enquanto ela está `pending`. */
function outcomeOf(row: PaymentRow): AuthorizeOutcome | null {
  if (row.status === "pending") return null;
  if (row.status === "failed") {
    return {
      ok: false,
      code: row.failureCode ?? "payment_declined",
      message: row.failureMessage ?? "O pagamento não foi aprovado.",
    };
  }
  return { ok: true, reply: summary(row) };
}

/** O erro garante que o provedor não cobrou nesta tentativa (ver `notCharged` em stripe.ts/gateway.ts). */
function certainlyNotCharged(error: unknown): boolean {
  return error instanceof AppError && error.details?.notCharged === true;
}

function inProgress(idempotencyKey: string): RetryableError {
  return new RetryableError(PAYMENT_IN_PROGRESS, "Outra tentativa desta cobrança ainda está em andamento.", {
    idempotencyKey,
  });
}

/**
 * Cobra uma vez só e responde o resultado (via `respond`):
 * 1. registra a cobrança `pending` e a segura (`claimed_until`) — commit
 *    próprio, antes do provedor. Já decidida: responde o que foi decidido.
 *    Segura por outra tentativa: lança `payment_in_progress` sem chamar o
 *    provedor (a fila tenta de novo; a outra tentativa é quem responde);
 * 2. chama o provedor, fora de transação;
 * 3. grava o resultado e a resposta juntos.
 *
 * Erro transitório devolve a cobrança (sem dono) e é relançado. Provedor
 * processando guarda a transação dele e é relançado também: não é recusa.
 * Cobrança que já tem a transação do provedor (ficou processando) não é
 * criada de novo: a tentativa pergunta a ele o que decidiu.
 */
export async function authorizePayment(
  database: PaymentsDatabase,
  input: AuthorizeInput,
  options: AuthorizeOptions,
): Promise<AuthorizeOutcome> {
  const claimed = await claimCharge(database, input);
  if (!claimed) {
    const row = await database.query.payments.findFirst({
      where: eq(payments.idempotencyKey, input.idempotencyKey),
    });
    const stored = row ? outcomeOf(row) : null;
    if (!stored) throw inProgress(input.idempotencyKey);
    await database.transaction((tx) => options.respond(tx, stored));
    return stored;
  }

  const respond = (tx: PaymentsTransaction, row: PaymentRow) => options.respond(tx, outcomeOf(row)!);
  let result: ChargeResult;
  try {
    result =
      (await lookup(claimed, options.deps)) ??
      (await charge(
        {
          amountCents: input.amountCents,
          method: input.method,
          idempotencyKey: input.idempotencyKey,
          attempt: input.attempt,
          paymentToken: input.paymentToken,
          orderId: input.orderId,
        },
        options.deps,
      ));
  } catch (error) {
    if (!isRetryable(error)) return outcomeOf(await settleFailed(database, claimed.id, error, respond))!;
    const notCharged = certainlyNotCharged(error);
    // Desistir é seguro só se NENHUMA tentativa pode ter cobrado.
    if (options.finalAttempt === true && notCharged && !claimed.outcomeUnknown) {
      return outcomeOf(await settleFailed(database, claimed.id, error, respond))!;
    }
    await releaseClaim(database, claimed.id, notCharged ? {} : { outcomeUnknown: true });
    throw error;
  }

  if (result.status === "processing") {
    await releaseClaim(database, claimed.id, {
      transactionId: result.transactionId,
      provider: result.provider,
      outcomeUnknown: true,
    });
    throw new RetryableError("payment_processing", "O provedor ainda está processando o pagamento.", {
      transactionId: result.transactionId,
    });
  }

  return outcomeOf(await settlePaid(database, claimed.id, result, respond))!;
}

/**
 * Registra a cobrança `pending` e a segura por `CHARGE_CLAIM_SECONDS` — numa
 * instrução só (`INSERT … ON CONFLICT DO UPDATE … WHERE`), sem "consulta,
 * decide, grava". Devolve a linha se esta tentativa ficou com ela: nova, ou
 * `pending` sem dono (a tentativa anterior devolveu, ou morreu e o prazo
 * venceu). Hora do banco nos dois lados da comparação. Assumir de quem
 * morreu no meio deixa o resultado desconhecido: ela pode ter cobrado.
 */
async function claimCharge(database: PaymentsDatabase, input: AuthorizeInput): Promise<PaymentRow | undefined> {
  const claimUntil = sql`now() + interval '${sql.raw(String(CHARGE_CLAIM_SECONDS))} seconds'`;
  const [row] = await database
    .insert(payments)
    .values({
      orderId: input.orderId,
      provider: providerFor(input.paymentToken),
      method: input.method,
      status: "pending",
      amountCents: input.amountCents,
      idempotencyKey: input.idempotencyKey,
      claimedUntil: claimUntil,
    })
    .onConflictDoUpdate({
      target: payments.idempotencyKey,
      set: {
        claimedUntil: claimUntil,
        outcomeUnknown: sql`"payments"."outcome_unknown" or "payments"."claimed_until" is not null`,
      },
      // `and` de duas condições nunca é `undefined`; o tipo dele é que não sabe.
      setWhere: and(
        eq(payments.status, "pending"),
        or(isNull(payments.claimedUntil), lt(payments.claimedUntil, sql`now()`)),
      )!,
    })
    .returning();
  return row;
}

type Settled = (tx: PaymentsTransaction, row: PaymentRow) => Promise<void>;

/**
 * Grava o resultado (só se a cobrança ainda está `pending`) e a resposta na
 * mesma transação. Se outra tentativa (ou a consulta de status) decidiu
 * primeiro, responde o que ela gravou — o provedor, pela chave, devolveu a
 * mesma coisa às duas.
 */
async function settle(
  database: PaymentsDatabase,
  paymentId: string,
  values: Partial<typeof payments.$inferInsert> & { status: "paid" | "failed" },
  onSettled: Settled,
): Promise<PaymentRow> {
  return database.transaction(async (tx) => {
    const [updated] = await tx
      .update(payments)
      .set({ ...values, claimedUntil: null })
      .where(and(eq(payments.id, paymentId), eq(payments.status, "pending")))
      .returning();
    const row = updated ?? (await tx.query.payments.findFirst({ where: eq(payments.id, paymentId) }));
    if (!row || row.status === "pending") {
      throw new RetryableError(PAYMENT_IN_PROGRESS, "Cobrança sem resultado gravado.", { paymentId });
    }
    await onSettled(tx, row);
    return row;
  });
}

function settlePaid(
  database: PaymentsDatabase,
  paymentId: string,
  result: Extract<ChargeResult, { status: "paid" }>,
  onSettled: Settled,
): Promise<PaymentRow> {
  return settle(
    database,
    paymentId,
    { status: "paid", provider: result.provider, transactionId: result.transactionId, paidAt: result.authorizedAt },
    onSettled,
  );
}

function settleFailed(database: PaymentsDatabase, paymentId: string, error: unknown, onSettled: Settled) {
  return settle(
    database,
    paymentId,
    { status: "failed", failureCode: errorCode(error), failureMessage: errorMessage(error) },
    onSettled,
  );
}

/** Devolve a cobrança `pending` (sem dono) para a próxima tentativa. Falhar aqui só adia: o prazo vence sozinho. */
async function releaseClaim(
  database: PaymentsDatabase,
  paymentId: string,
  values: Partial<typeof payments.$inferInsert> = {},
): Promise<void> {
  try {
    await database
      .update(payments)
      .set({ ...values, claimedUntil: null })
      .where(and(eq(payments.id, paymentId), eq(payments.status, "pending")));
  } catch (error) {
    logger.warn("não devolveu a cobrança; o prazo dela vence sozinho", { paymentId, error: errorMessage(error) });
  }
}

/** Compensação de `authorizePayment`: estorna o que foi cobrado. */
export async function refundPayment(
  executor: PaymentsExecutor,
  input: { orderId: string; idempotencyKey?: string; requireCharge?: boolean },
  deps?: GatewayDeps,
): Promise<{ refunded: boolean }> {
  let payment = input.idempotencyKey
    ? await executor.query.payments.findFirst({ where: eq(payments.idempotencyKey, input.idempotencyKey) })
    : await executor.query.payments.findFirst({ where: eq(payments.orderId, input.orderId) });
  // Cobrança antiga, de antes da chave de idempotência: acha pelo pedido.
  if (!payment && input.requireCharge) {
    payment = await executor.query.payments.findFirst({
      where: and(eq(payments.orderId, input.orderId), isNull(payments.idempotencyKey)),
    });
  }

  if (!payment || payment.status === "failed") {
    if (input.requireCharge) {
      throw new PermanentError("nothing_to_refund", "Pagamentos não tem cobrança aprovada para este pedido.", {
        orderId: input.orderId,
      });
    }
    return { refunded: false };
  }
  if (payment.status === "refunded") return { refunded: true };
  // Cobrança ainda sem resultado: não há o que estornar AINDA.
  if (payment.status === "pending") throw inProgress(payment.idempotencyKey ?? input.orderId);

  await reverse(
    {
      transactionId: payment.transactionId,
      provider: payment.provider,
      idempotencyKey: payment.idempotencyKey ?? `payment:${payment.id}`,
    },
    deps,
  );

  const updated = await executor
    .update(payments)
    .set({ status: "refunded" })
    .where(and(eq(payments.id, payment.id), inArray(payments.status, ["authorized", "paid"])))
    .returning({ id: payments.id });
  if (updated.length > 0) return { refunded: true };

  // Outra cópia do comando estornou no meio-tempo (o provedor viu a mesma
  // chave): estornado é estornado, para quem pediu também.
  const current = await executor.query.payments.findFirst({
    where: eq(payments.id, payment.id),
    columns: { status: true },
  });
  return { refunded: current?.status === "refunded" };
}

/**
 * Extrato para a conciliação (`payments.ledger`): as cobranças que deixam
 * dinheiro com a loja (`authorized`, `paid`) ou que ainda não têm resultado
 * (`pending`, ou `interrupted` se ninguém está cobrando), em ordem de id,
 * uma página por vez. Recusadas e estornadas não entram: não há o que
 * conferir nelas. Só lê.
 */
export async function listLedger(executor: PaymentsExecutor, input: LedgerCommand): Promise<LedgerReply> {
  const limit = Math.max(1, Math.min(input.limit, LEDGER_MAX_PAGE));
  const rows = await executor
    .select({
      id: payments.id,
      orderId: payments.orderId,
      status: payments.status,
      amountCents: payments.amountCents,
      outcomeUnknown: payments.outcomeUnknown,
      createdAt: payments.createdAt,
      claimActive: sql<boolean>`coalesce(${payments.claimedUntil} > now(), false)`,
    })
    .from(payments)
    .where(
      and(
        inArray(payments.status, ["pending", "authorized", "paid"]),
        input.since ? gte(payments.createdAt, new Date(input.since)) : undefined,
        input.after ? gt(payments.id, input.after) : undefined,
      ),
    )
    .orderBy(asc(payments.id))
    .limit(limit + 1);

  const page = rows.slice(0, limit);
  return {
    entries: page.map((row) => ({
      paymentId: row.id,
      orderId: row.orderId,
      state: row.status === "pending" && !row.claimActive ? "interrupted" : row.status,
      amountCents: row.amountCents,
      outcomeUnknown: row.outcomeUnknown,
      createdAt: row.createdAt.toISOString(),
    })),
    next: rows.length > limit ? page[page.length - 1].id : null,
  };
}

/** O estado de uma cobrança na linguagem do contrato. */
function statusReplyOf(payment: PaymentRow, claimActive = false): StatusReply {
  if (payment.status === "pending") return { state: claimActive ? "pending" : "interrupted" };
  if (payment.status === "failed") {
    const failure = outcomeOf(payment);
    return failure && !failure.ok
      ? { state: "failed", failureCode: failure.code, failureMessage: failure.message }
      : { state: "failed" };
  }
  return { state: payment.status, ...summary(payment) };
}

/**
 * Consulta pela chave de idempotência (comando `payments.status`), quando a
 * resposta da cobrança não chegou no prazo. Não cobra nunca:
 * - decidida → responde o que foi;
 * - uma tentativa está no provedor agora → `pending` (quem pediu espera);
 * - ficou processando no Stripe → pergunta a ele pelo PaymentIntent (só
 *   lê) e, se ele já decidiu, registra o resultado junto com a resposta;
 * - começou e ninguém está cobrando → `interrupted` (quem pediu reenvia o
 *   comando, com a mesma chave).
 */
export async function checkPaymentStatus(
  database: PaymentsDatabase,
  idempotencyKey: string,
  options: { respond: (tx: PaymentsTransaction, reply: StatusReply) => Promise<void>; deps?: GatewayDeps | undefined },
): Promise<StatusReply> {
  const payment = await database.query.payments.findFirst({
    where: eq(payments.idempotencyKey, idempotencyKey),
    extras: { claimActive: sql<boolean>`coalesce(${payments.claimedUntil} > now(), false)`.as("claim_active") },
  });
  const reply = async (value: StatusReply) => {
    await database.transaction((tx) => options.respond(tx, value));
    return value;
  };
  if (!payment) return reply({ state: "not_found" });
  if (payment.status !== "pending" || payment.claimActive) return reply(statusReplyOf(payment, payment.claimActive));

  let result: ChargeResult | null;
  try {
    result = await lookup(payment, options.deps);
  } catch (error) {
    if (isRetryable(error)) throw error;
    const row = await settleFailed(database, payment.id, error, (tx, settled) =>
      options.respond(tx, statusReplyOf(settled)),
    );
    return statusReplyOf(row);
  }
  if (!result) return reply(statusReplyOf(payment));
  if (result.status === "processing") return reply({ state: "pending" });
  const row = await settlePaid(database, payment.id, result, (tx, settled) =>
    options.respond(tx, statusReplyOf(settled)),
  );
  return statusReplyOf(row);
}

export { PROVIDER };
