/**
 * Caso de uso (de operação): conciliar pagamentos e pedidos.
 *
 * A loja não lê as cobranças no banco de pagamentos, nem para conferir. Então pergunta,
 * pelo contrato: pede o extrato (`payments.ledger`) das cobranças aprovadas ou
 * sem resultado, uma página por mensagem, e guarda a foto do lado dela
 * (`payment_ledger_entries`) enquanto a conversa dura. Na última página
 * compara a foto com os pedidos e as sagas (`lib/domain/payment-reconciliation`, a
 * regra pura), grava as divergências na conciliação e apaga a foto. Cada
 * divergência vira alerta crítico no painel e no e-mail do cron
 * (`computeAlerts`, lido por `composition/alerts.ts`) e linha de erro no log.
 *
 * Quem roda: o cron da fila e o worker de pé, de hora em hora (o intervalo
 * mínimo segura quem chamar mais vezes). Uma conciliação por vez (índice
 * único parcial); a que ficou sem resposta (pagamentos fora, mensagem
 * perdida) é abandonada pela seguinte. A resposta repetida ou fora de ordem é
 * ignorada: a página esperada é sempre a próxima.
 *
 * Só olha uma janela (90 dias de cobranças e de pedidos pagos): conciliação
 * que relê a história inteira a cada hora não fica barata nunca.
 */

import { and, desc, eq, lt, ne, sql } from "drizzle-orm";
import { db, type Transaction } from "@/db";
import { paymentLedgerEntries, paymentReconciliations } from "@/db/schema";
import { createLogger } from "@/lib/logger";
import { REVENUE_STATUSES } from "@/lib/domain/order-status";
import {
  findPaymentDiscrepancies,
  type Discrepancy,
  type LedgerCharge,
  type OrderSnapshot,
  type SagaSnapshot,
} from "@/lib/domain/payment-reconciliation";
import { enqueue, type QueueMessage } from "@/queue";
import { readReplyResult, withReplyTo } from "@/queue/reply";
import { CHECKOUT_SAGA_TYPE } from "@/saga/definitions/checkout";
import { REFUND_SAGA_TYPE } from "@/saga/definitions/refund";
import { SAGA_QUEUE } from "@/saga/messaging";
import {
  isPaymentState,
  LEDGER_MAX_PAGE,
  PAYMENT_LEDGER,
  PAYMENTS_QUEUE,
  type LedgerCommand,
  type LedgerEntry,
} from "@/services/payments/contract";
import { PermanentError } from "@/shared/errors";

const logger = createLogger("conciliacao");

/** Tipo da resposta de cada página do extrato (volta pela fila da loja). */
export const LEDGER_REPLY = "reconciliation.ledger";
/** Intervalo mínimo entre duas conciliações (quem chama mais vezes não repete trabalho). */
export const RECONCILIATION_INTERVAL_MS = 60 * 60_000;
/** Sem a última página depois disso, a conciliação é abandonada e a próxima começa do zero. */
export const RECONCILIATION_TIMEOUT_MS = 15 * 60_000;
/** Janela da conciliação: cobranças e pedidos pagos desde então. */
export const RECONCILIATION_WINDOW_MS = 90 * 24 * 60 * 60_000;

export type StartReconciliationResult =
  { started: true; runId: string } | { started: false; reason: "running" | "recent" };

export async function startPaymentReconciliation(
  options: { now?: Date; minIntervalMs?: number; pageSize?: number } = {},
): Promise<StartReconciliationResult> {
  const now = options.now ?? new Date();
  const minIntervalMs = options.minIntervalMs ?? RECONCILIATION_INTERVAL_MS;
  const pageSize = Math.min(options.pageSize ?? LEDGER_MAX_PAGE, LEDGER_MAX_PAGE);

  return db.transaction(async (tx): Promise<StartReconciliationResult> => {
    const abandoned = await tx
      .update(paymentReconciliations)
      .set({ status: "abandoned", error: "Pagamentos não respondeu o extrato a tempo.", finishedAt: now })
      .where(
        and(
          eq(paymentReconciliations.status, "running"),
          lt(paymentReconciliations.startedAt, new Date(now.getTime() - RECONCILIATION_TIMEOUT_MS)),
        ),
      )
      .returning({ id: paymentReconciliations.id });
    for (const { id } of abandoned) {
      await tx.delete(paymentLedgerEntries).where(eq(paymentLedgerEntries.runId, id));
      logger.warn("conciliação abandonada: pagamentos não respondeu", { runId: id });
    }

    const [latest] = await tx
      .select({ status: paymentReconciliations.status, startedAt: paymentReconciliations.startedAt })
      .from(paymentReconciliations)
      .where(ne(paymentReconciliations.status, "abandoned"))
      .orderBy(desc(paymentReconciliations.startedAt))
      .limit(1);
    if (latest?.status === "running") return { started: false, reason: "running" };
    if (latest && now.getTime() - latest.startedAt.getTime() < minIntervalMs) {
      return { started: false, reason: "recent" };
    }

    // Duas chamadas ao mesmo tempo: o índice único parcial deixa uma só.
    const [run] = await tx
      .insert(paymentReconciliations)
      .values({ status: "running", startedAt: now })
      .onConflictDoNothing()
      .returning({ id: paymentReconciliations.id });
    if (!run) return { started: false, reason: "running" };

    await requestPage(tx, run.id, 1, { since: sinceOf(now), limit: pageSize });
    logger.info("conciliação começou", { runId: run.id });
    return { started: true, runId: run.id };
  });
}

/** Handlers que o worker (de pé ou embutido) pluga na fila da loja. */
export const reconciliationHandlers = {
  [LEDGER_REPLY]: (message: QueueMessage) => handleLedgerReply(message),
};

/** Handler de `reconciliation.ledger`: uma página do extrato chegou. */
export async function handleLedgerReply(message: QueueMessage): Promise<void> {
  const { runId, page, limit } = message.payload;
  if (typeof runId !== "string" || typeof page !== "number" || typeof limit !== "number") {
    throw new PermanentError("invalid_message", "resposta do extrato sem conciliação ou página");
  }
  const result = readReplyResult(message.payload);

  await db.transaction(async (tx) => {
    const [run] = await tx
      .select()
      .from(paymentReconciliations)
      .where(eq(paymentReconciliations.id, runId))
      .for("update");
    // Conciliação abandonada, terminada ou página repetida: nada a fazer.
    if (!run || run.status !== "running" || page !== run.pages + 1) return;

    const reply = result?.ok ? parseLedgerReply(result.output) : null;
    if (!reply) {
      const error = result && !result.ok ? `${result.code}: ${result.message}` : "resposta do extrato inválida";
      await tx
        .update(paymentReconciliations)
        .set({ status: "abandoned", error, finishedAt: new Date() })
        .where(eq(paymentReconciliations.id, runId));
      await tx.delete(paymentLedgerEntries).where(eq(paymentLedgerEntries.runId, runId));
      logger.error("conciliação abandonada: pagamentos recusou o extrato", { runId, error });
      return;
    }

    if (reply.entries.length > 0) {
      await tx
        .insert(paymentLedgerEntries)
        .values(
          reply.entries.map((entry) => ({
            runId,
            paymentId: entry.paymentId,
            orderId: entry.orderId,
            state: entry.state,
            amountCents: entry.amountCents,
            outcomeUnknown: entry.outcomeUnknown,
            chargedAt: new Date(entry.createdAt),
          })),
        )
        .onConflictDoNothing();
    }
    await tx
      .update(paymentReconciliations)
      .set({ pages: page, chargesChecked: run.chargesChecked + reply.entries.length })
      .where(eq(paymentReconciliations.id, runId));

    if (reply.next) {
      await requestPage(tx, runId, page + 1, { since: sinceOf(run.startedAt), after: reply.next, limit });
      return;
    }
    await finish(tx, run.id, run.startedAt);
  });
}

/** A última conciliação terminada — o que o painel mostra e o que os alertas leem. */
export async function latestPaymentReconciliation() {
  const [run] = await db
    .select()
    .from(paymentReconciliations)
    .where(eq(paymentReconciliations.status, "finished"))
    .orderBy(desc(paymentReconciliations.finishedAt))
    .limit(1);
  return run ? { ...run, findings: run.findings as Discrepancy[] } : null;
}

// ---------------------------------------------------------------------------

function sinceOf(snapshotAt: Date): string {
  return new Date(snapshotAt.getTime() - RECONCILIATION_WINDOW_MS).toISOString();
}

async function requestPage(tx: Transaction, runId: string, page: number, command: LedgerCommand): Promise<void> {
  await enqueue(tx, {
    type: PAYMENT_LEDGER,
    queue: PAYMENTS_QUEUE,
    payload: withReplyTo(command, {
      type: LEDGER_REPLY,
      queue: SAGA_QUEUE,
      payload: { runId, page, limit: command.limit },
    }),
    maxAttempts: 3,
  });
}

/**
 * Compara a foto com a loja, grava as divergências e apaga a foto. Tudo em
 * SQL de conjunto (sem lista de ids indo e voltando): os pedidos do extrato e
 * os pagos da janela, a saga mais recente de cada papel, os apagados (LGPD).
 */
async function finish(tx: Transaction, runId: string, snapshotAt: Date): Promise<void> {
  const charges: LedgerCharge[] = (
    await tx.select().from(paymentLedgerEntries).where(eq(paymentLedgerEntries.runId, runId))
  ).map((entry) => ({
    paymentId: entry.paymentId,
    orderId: entry.orderId,
    state: entry.state,
    amountCents: entry.amountCents,
    outcomeUnknown: entry.outcomeUnknown,
    chargedAt: entry.chargedAt,
  }));

  const revenue = sql.join(
    REVENUE_STATUSES.map((status) => sql`${status}`),
    sql`, `,
  );
  const since = sinceOf(snapshotAt);
  const scope = sql`
    select o.id, o.order_number, o.status::text as status, o.updated_at
    from orders o
    where o.id in (select order_id from payment_ledger_entries where run_id = ${runId})
       or (o.status in (${revenue}) and o.created_at >= ${since}::timestamptz)
  `;
  const orderRows = await tx.execute<{ id: string; order_number: string; status: string; updated_at: Date | string }>(
    scope,
  );
  const sagaRows = await tx.execute<{
    type: string;
    correlation_id: string;
    status: string;
    updated_at: Date | string;
  }>(sql`
    select distinct on (s.type, s.correlation_id) s.type, s.correlation_id, s.status::text as status, s.updated_at
    from sagas s
    join (${scope}) o on o.order_number = s.correlation_id
    where s.type in (${CHECKOUT_SAGA_TYPE}, ${REFUND_SAGA_TYPE})
    order by s.type, s.correlation_id, s.created_at desc
  `);
  const erasedRows = await tx.execute<{ order_id: string }>(sql`
    select e.order_id from erased_orders e
    where e.order_id in (select order_id from payment_ledger_entries where run_id = ${runId})
  `);

  const orders: OrderSnapshot[] = orderRows.rows.map((row) => ({
    id: row.id,
    orderNumber: row.order_number,
    status: row.status,
    updatedAt: new Date(row.updated_at),
  }));
  const sagas: SagaSnapshot[] = sagaRows.rows.map((row) => ({
    role: row.type === REFUND_SAGA_TYPE ? "refund" : "checkout",
    orderNumber: row.correlation_id,
    status: row.status,
    updatedAt: new Date(row.updated_at),
  }));

  const findings = findPaymentDiscrepancies({
    charges,
    orders,
    sagas,
    erasedOrderIds: erasedRows.rows.map((row) => row.order_id),
    snapshotAt,
  });

  await tx
    .update(paymentReconciliations)
    .set({ status: "finished", findings, ordersChecked: orders.length, finishedAt: new Date() })
    .where(eq(paymentReconciliations.id, runId));
  await tx.delete(paymentLedgerEntries).where(eq(paymentLedgerEntries.runId, runId));

  for (const found of findings) {
    logger.error("divergência entre pagamentos e pedidos", { runId, ...found });
  }
  logger.info("conciliação terminou", {
    runId,
    charges: charges.length,
    orders: orders.length,
    findings: findings.length,
  });
}

function parseLedgerReply(output: Record<string, unknown>): { entries: LedgerEntry[]; next: string | null } | null {
  const { entries, next } = output;
  if (!Array.isArray(entries) || (next !== null && typeof next !== "string")) return null;
  const parsed: LedgerEntry[] = [];
  for (const raw of entries) {
    const entry = (raw ?? {}) as Record<string, unknown>;
    if (
      typeof entry.paymentId !== "string" ||
      typeof entry.orderId !== "string" ||
      !isPaymentState(entry.state) ||
      typeof entry.amountCents !== "number" ||
      typeof entry.outcomeUnknown !== "boolean" ||
      typeof entry.createdAt !== "string" ||
      Number.isNaN(Date.parse(entry.createdAt))
    ) {
      return null;
    }
    parsed.push({
      paymentId: entry.paymentId,
      orderId: entry.orderId,
      state: entry.state,
      amountCents: entry.amountCents,
      outcomeUnknown: entry.outcomeUnknown,
      createdAt: entry.createdAt,
    });
  }
  return { entries: parsed, next: next ?? null };
}
