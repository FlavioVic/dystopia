/**
 * Leitura e escrita das sagas no banco: o log dos passos (`saga_steps`), o
 * estado da saga (`sagas`) e o lease. Sem regra: quem decide o que gravar, e
 * quando, é o orquestrador (`orchestrator.ts`, `compensation.ts`,
 * `replies.ts`). As consultas do fim servem à reconciliação, ao painel e aos
 * casos de uso.
 */

import { and, asc, desc, eq, inArray, isNull, lt, or, sql } from "drizzle-orm";
import { db, type Executor, type Transaction } from "@/db";
import { sagaSteps, sagas } from "@/db/schema";
import type { Context } from "./step-rules";
import { isRemoteStep, type SagaStep } from "./types";

export type SagaRow = typeof sagas.$inferSelect;
export type SagaStepRow = typeof sagaSteps.$inferSelect;

/** Quem "segura" a saga durante o backoff de um retry. */
export const BACKOFF_HOLDER = "backoff";

export async function loadSteps(sagaId: string): Promise<SagaStepRow[]> {
  return db.query.sagaSteps.findMany({
    where: eq(sagaSteps.sagaId, sagaId),
    orderBy: [asc(sagaSteps.position)],
  });
}

export async function upsertStep(
  tx: Transaction,
  sagaId: string,
  step: SagaStep<never>,
  position: number,
  attempt: number,
  now: Date,
): Promise<void> {
  await tx
    .insert(sagaSteps)
    .values({ sagaId, name: step.name, position, status: "pending", attempts: attempt, startedAt: now })
    .onConflictDoUpdate({
      target: [sagaSteps.sagaId, sagaSteps.name],
      set: { status: "pending", attempts: attempt, error: null, finishedAt: null },
    });
}

export async function finishStep(
  tx: Transaction,
  sagaId: string,
  name: string,
  status: SagaStepRow["status"],
  output: unknown,
  at: Date,
  error: string | null = null,
  counters: { attempts?: number; compensationAttempts?: number } = {},
): Promise<void> {
  await tx
    .update(sagaSteps)
    .set({
      status,
      output: output === undefined ? null : output,
      error,
      finishedAt: at,
      deadlineAt: null,
      ...(counters.attempts == null ? {} : { attempts: counters.attempts }),
      ...(counters.compensationAttempts == null ? {} : { compensationAttempts: counters.compensationAttempts }),
    })
    .where(and(eq(sagaSteps.sagaId, sagaId), eq(sagaSteps.name, name)));
}

/** Passo remoto enviado: `waiting`, com o prazo da resposta (se o passo tiver). */
export async function markWaiting(tx: Transaction, sagaId: string, step: SagaStep<never>, now: Date): Promise<void> {
  const timeoutMs = isRemoteStep(step) ? step.timeoutMs : undefined;
  await tx
    .update(sagaSteps)
    .set({
      status: "waiting",
      error: null,
      statusChecks: 0,
      deadlineAt: timeoutMs ? new Date(now.getTime() + timeoutMs) : null,
    })
    .where(and(eq(sagaSteps.sagaId, sagaId), eq(sagaSteps.name, step.name)));
}

export async function countCompensationAttempt(
  tx: Transaction,
  sagaId: string,
  name: string,
  compensationAttempts: number,
): Promise<void> {
  await tx
    .update(sagaSteps)
    .set({ compensationAttempts })
    .where(and(eq(sagaSteps.sagaId, sagaId), eq(sagaSteps.name, name)));
}

export async function recordStepError(tx: Transaction, sagaId: string, name: string, error: string): Promise<void> {
  await tx
    .update(sagaSteps)
    .set({ error })
    .where(and(eq(sagaSteps.sagaId, sagaId), eq(sagaSteps.name, name)));
}

export async function writeSaga(
  tx: Transaction,
  sagaId: string,
  values: Partial<typeof sagas.$inferInsert>,
): Promise<void> {
  await tx.update(sagas).set(values).where(eq(sagas.id, sagaId));
}

// --- fencing do lease ------------------------------------------------------
//
// O lease vence sozinho (worker morto não trava a saga), então um executor
// pode PERDÊ-LO sem saber: processo pausado, máquina congelada, rede parada
// mais que o lease. Quando ele volta, outro já assumiu. Toda gravação de quem
// executa diz quem é (`holder`) e só vale se o lease ainda for dele.

/** O executor perdeu o lease (venceu e outro assumiu): o que ele ia gravar não vale mais. */
export class LeaseLostError extends Error {
  constructor(
    readonly sagaId: string,
    readonly holder: string,
  ) {
    super(`o executor ${holder} perdeu o lease da saga ${sagaId}`);
    this.name = "LeaseLostError";
  }
}

/**
 * Primeira coisa de toda transação que aplica passo ou grava a saga: trava a
 * linha da saga e confere que o lease ainda é de `holder`. Com a linha
 * travada, ninguém assume no meio da transação (o UPDATE do lease espera o
 * commit); sem o lease, a transação aborta e nada dela fica.
 */
export async function holdLease(tx: Transaction, sagaId: string, holder: string): Promise<void> {
  const held = await tx
    .select({ id: sagas.id })
    .from(sagas)
    .where(and(eq(sagas.id, sagaId), eq(sagas.lockedBy, holder)))
    .for("update");
  if (held.length === 0) throw new LeaseLostError(sagaId, holder);
}

const heldBy = (sagaId: string, holder: string) => and(eq(sagas.id, sagaId), eq(sagas.lockedBy, holder));

/** Gravação de uma linha só, fora de transação: cercada pelo dono do lease. */
async function fencedUpdate(sagaId: string, holder: string, values: Partial<typeof sagas.$inferInsert>) {
  const updated = await db.update(sagas).set(values).where(heldBy(sagaId, holder)).returning({ id: sagas.id });
  if (updated.length === 0) throw new LeaseLostError(sagaId, holder);
}

export async function persistProgress(
  sagaId: string,
  holder: string,
  currentStep: number,
  context: Context,
  now: Date,
): Promise<void> {
  await fencedUpdate(sagaId, holder, { currentStep, context, updatedAt: now });
}

/** Solta o lease — se ainda for de `holder`. O de quem assumiu fica onde está. */
export async function releaseLease(sagaId: string, holder: string, now: Date, lastError?: string): Promise<void> {
  await db
    .update(sagas)
    .set({ lockedBy: null, leaseUntil: null, updatedAt: now, ...(lastError ? { lastError } : {}) })
    .where(heldBy(sagaId, holder));
}

/** Backoff: a saga fica "ocupada" até a hora do retry (ver invariante 1). */
export async function holdUntil(sagaId: string, holder: string, runAt: Date, lastError: string): Promise<void> {
  await fencedUpdate(sagaId, holder, { lockedBy: BACKOFF_HOLDER, leaseUntil: runAt, lastError, updatedAt: new Date() });
}

export async function markFailed(sagaId: string, holder: string, reason: string, now: Date): Promise<void> {
  await fencedUpdate(sagaId, holder, {
    status: "failed",
    lastError: reason,
    lockedBy: null,
    leaseUntil: null,
    finishedAt: now,
    updatedAt: now,
  });
}

/**
 * Sagas em execução sem ninguém nelas (lease livre ou vencido) e sem progresso
 * há `idleMs` — candidatas a perder a mensagem de avanço (DLQ, broker que
 * perdeu a fila). Usado na reconciliação. Saga com passo `waiting` fica de
 * fora: ela não está parada, está esperando uma resposta que já está garantida
 * pela outbox dos dois lados.
 */
export async function findStaleSagas(now: Date, limit = 50, idleMs = 60_000): Promise<SagaRow[]> {
  return db.query.sagas.findMany({
    where: and(
      inArray(sagas.status, ["running", "compensating"]),
      or(isNull(sagas.leaseUntil), lt(sagas.leaseUntil, now)),
      lt(sagas.updatedAt, new Date(now.getTime() - idleMs)),
      // SQL cru de propósito: na API relacional (db.query) o Drizzle reescreve
      // colunas de OUTRA tabela com o apelido da principal ("sagas"."saga_id").
      sql`not exists (select 1 from saga_steps st where st.saga_id = ${sagas.id} and st.status = 'waiting')`,
    ),
    orderBy: [asc(sagas.createdAt)],
    limit,
  });
}

/** Libera leases vencidos (worker morto). Retorna quantas sagas foram liberadas. */
export async function releaseExpiredLeases(now: Date): Promise<number> {
  const rows = await db
    .update(sagas)
    .set({ lockedBy: null, leaseUntil: null, updatedAt: now })
    .where(
      and(
        inArray(sagas.status, ["running", "compensating"]),
        sql`${sagas.leaseUntil} is not null`,
        lt(sagas.leaseUntil, now),
      ),
    )
    .returning({ id: sagas.id });
  return rows.length;
}

export async function getSagaById(sagaId: string): Promise<SagaRow | undefined> {
  return db.query.sagas.findFirst({ where: eq(sagas.id, sagaId) });
}

export async function getSagaWithSteps(sagaId: string) {
  return db.query.sagas.findFirst({
    where: eq(sagas.id, sagaId),
    with: { steps: { orderBy: [asc(sagaSteps.position)] } },
  });
}

/**
 * A saga mais recente de um tipo para uma correlação (o número do pedido).
 * O tipo é obrigatório: o mesmo pedido tem a saga do checkout e, se for
 * estornado, a do estorno.
 */
export async function getSagaByCorrelationId(correlationId: string, type: string, executor: Executor = db) {
  return executor.query.sagas.findFirst({
    where: and(eq(sagas.correlationId, correlationId), eq(sagas.type, type)),
    orderBy: [desc(sagas.createdAt)],
    with: { steps: { orderBy: [asc(sagaSteps.position)] } },
  });
}
