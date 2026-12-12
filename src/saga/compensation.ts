/**
 * Compensação: desfaz, em ordem reversa, os passos que a saga já aplicou —
 * depois de uma falha definitiva antes do pivô (ver as invariantes em
 * `orchestrator.ts`). Cada desfazer tem o seu contador de tentativas
 * (`saga_steps.compensation_attempts`), contado antes de executar; esgotado,
 * a saga para em `failed` e espera alguém corrigir a causa e pedir
 * "Desfazer de novo".
 */

import { db } from "@/db";
import { createLogger } from "@/lib/logger";
import { nextRunAt } from "@/queue/backoff";
import { errorMessage } from "@/shared/errors";
import { dispatchStepRequest } from "./messaging";
import type { AdvanceOptions, AdvanceOutcome } from "./orchestrator";
import { isSkipped, type Context } from "./step-rules";
import {
  countCompensationAttempt,
  finishStep,
  holdLease,
  holdUntil,
  LeaseLostError,
  markFailed,
  markWaiting,
  recordStepError,
  releaseLease,
  writeSaga,
  type SagaRow,
  type SagaStepRow,
} from "./store";
import { isRemoteStep, type SagaDefinition, type StepContext } from "./types";

const logger = createLogger("saga");

export async function compensate(
  saga: SagaRow,
  definition: SagaDefinition<never>,
  payload: never,
  options: AdvanceOptions & {
    workerId: string;
    now: Date;
    reason: string;
    code: string;
    context: Context;
    stepRows: SagaStepRow[];
    maxAttempts: number;
  },
): Promise<AdvanceOutcome> {
  const { now, reason, code, context, maxAttempts } = options;
  const holder = options.workerId;
  const byName = new Map(definition.steps.map((step) => [step.name, step] as const));

  // Desfazer remoto em andamento: não compensa o passo anterior por cima.
  const waitingRow = options.stepRows.find((row) => row.status === "waiting");
  if (waitingRow) {
    await releaseLease(saga.id, holder, now);
    return { status: "waiting", step: waitingRow.name };
  }

  const applied = [...options.stepRows]
    .filter((row) => row.status === "completed")
    .sort((a, b) => b.position - a.position);

  for (const row of applied) {
    const step = byName.get(row.name);
    // Contador próprio da compensação: as tentativas de APLICAR o passo não
    // contam aqui (um passo aplicado na 2ª tentativa desfaz com todas as dele).
    const attempt = row.compensationAttempts + 1;
    const ctx: StepContext<never> = {
      sagaId: saga.id,
      correlationId: saga.correlationId,
      payload,
      context,
      attempt,
    };

    if (step && isRemoteStep(step) && step.compensateRequest && !isSkipped(row.output)) {
      const request = step.compensateRequest(ctx);
      await db.transaction(async (tx) => {
        await holdLease(tx, saga.id, holder);
        await markWaiting(tx, saga.id, step, now);
        await dispatchStepRequest(tx, { sagaId: saga.id, step: row.name, phase: "compensate", request, maxAttempts });
        await writeSaga(tx, saga.id, { updatedAt: now });
      });
      await releaseLease(saga.id, holder, now);
      logger.debug("compensação remota enviada, aguardando resposta", { sagaId: saga.id, step: row.name });
      return { status: "waiting", step: row.name };
    }

    // Mesma regra do caminho feliz: a tentativa conta ANTES de executar, e a
    // que passa do máximo não roda (as anteriores morreram no meio).
    if (attempt > maxAttempts) {
      const fatal = `compensação de ${row.name} falhou: ${attempt - 1} tentativas terminaram sem resultado`;
      await markFailed(saga.id, holder, fatal, now);
      logger.error("saga precisa de intervenção manual", { sagaId: saga.id, step: row.name, error: fatal });
      return { status: "failed", reason: fatal };
    }
    await db.transaction(async (tx) => {
      await holdLease(tx, saga.id, holder);
      await countCompensationAttempt(tx, saga.id, row.name, attempt);
    });

    try {
      await db.transaction(async (tx) => {
        await holdLease(tx, saga.id, holder);
        const skipped = isSkipped(row.output);
        if (step && !isRemoteStep(step) && step.compensate && !skipped) {
          await step.compensate(ctx, tx);
        }
        await finishStep(tx, saga.id, row.name, "compensated", row.output, new Date(), null, {
          compensationAttempts: attempt,
        });
      });
      logger.debug("passo compensado", { sagaId: saga.id, step: row.name });
    } catch (error) {
      if (error instanceof LeaseLostError) throw error;
      const message = errorMessage(error);

      if (attempt < maxAttempts) {
        const runAt = nextRunAt(attempt, now, options.backoff);
        await db.transaction(async (tx) => {
          await holdLease(tx, saga.id, holder);
          await recordStepError(tx, saga.id, row.name, message);
        });
        await holdUntil(saga.id, holder, runAt, message);
        logger.warn("compensação falhou, vai tentar de novo", {
          sagaId: saga.id,
          step: row.name,
          attempt,
          runAt: runAt.toISOString(),
        });
        return { status: "retry", step: row.name, runAt, reason: message };
      }

      const fatal = `compensação de ${row.name} falhou: ${message}`;
      await markFailed(saga.id, holder, fatal, now);
      logger.error("saga precisa de intervenção manual", { sagaId: saga.id, step: row.name, error: message });
      return { status: "failed", reason: fatal };
    }
  }

  await db.transaction(async (tx) => {
    await holdLease(tx, saga.id, holder);
    if (definition.onCompensated) {
      await definition.onCompensated(
        { sagaId: saga.id, correlationId: saga.correlationId, payload, context, attempt: 1 },
        tx,
        { code, reason },
      );
    }
    await writeSaga(tx, saga.id, {
      status: "compensated",
      lockedBy: null,
      leaseUntil: null,
      // O motivo do desfecho — não o erro de algum retry que ficou para trás.
      lastError: `${code}: ${reason}`,
      finishedAt: now,
      updatedAt: now,
    });
  });

  logger.info("saga compensada", { sagaId: saga.id, code, reason });
  return { status: "compensated", code, reason };
}
