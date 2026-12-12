/**
 * Respostas dos passos remotos (invariantes 5 e 8 de `orchestrator.ts`): a
 * resposta é aplicada ao log do passo uma vez só, e passo `waiting` com prazo
 * vencido é cobrado — consulta de status ou reenvio do comando. Nada aqui
 * avança a saga: quem recebe a resposta avança depois (ver `runner.ts`).
 */

import { and, asc, eq, inArray, lt } from "drizzle-orm";
import { db, type Executor, type Transaction } from "@/db";
import { sagaSteps, sagas } from "@/db/schema";
import { createLogger } from "@/lib/logger";
import { dispatchStepRequest, type StepPhase, type StepReply } from "./messaging";
import { getSagaDefinition } from "./registry";
import { stepMaxAttempts, type Context } from "./step-rules";
import { finishStep, writeSaga, type SagaStepRow } from "./store";
import { isRemoteStep, MAX_STEP_DEADLINE_MS, type RemoteSagaStep, type StepContext } from "./types";

const logger = createLogger("saga");

/**
 * Aplica a resposta de um passo remoto ao log do passo. Idempotente: só mexe
 * se o passo ainda está `waiting` — resposta repetida (entrega "pelo menos
 * uma vez") ou atrasada vira no-op. Não avança a saga; quem chama avança
 * depois (ver runner). Devolve se a resposta mudou o passo.
 */
export async function applyStepReply(reply: StepReply, options: { now?: Date } = {}): Promise<boolean> {
  const now = options.now ?? new Date();
  return db.transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(sagaSteps)
      .where(and(eq(sagaSteps.sagaId, reply.sagaId), eq(sagaSteps.name, reply.step)))
      .for("update");
    if (!row || row.status !== "waiting") return false;

    if (reply.kind === "status") return applyStatusReply(tx, reply, row, now);

    // Tentativas que o outro serviço gastou (o retry agora é dele). As de
    // desfazer vão para o contador da compensação.
    const attempts =
      reply.phase === "invoke" ? reply.result.attempts : row.compensationAttempts + reply.result.attempts;
    await applyResult(tx, reply, row, reply.result, attempts, now);
    return true;
  });
}

async function applyResult(
  tx: Transaction,
  reply: Pick<StepReply, "sagaId" | "step" | "phase">,
  row: SagaStepRow,
  result: StepReply["result"],
  attempts: number,
  now: Date,
): Promise<void> {
  if (reply.phase === "invoke") {
    if (result.ok) {
      await finishStep(tx, reply.sagaId, reply.step, "completed", result.output, now, null, { attempts });
    } else {
      await finishStep(tx, reply.sagaId, reply.step, "failed", { code: result.code }, now, result.message, {
        attempts,
      });
    }
    return;
  }

  if (result.ok) {
    await finishStep(tx, reply.sagaId, reply.step, "compensated", row.output, now, null, {
      compensationAttempts: attempts,
    });
    return;
  }

  // Desfazer remoto falhou de vez: algo aplicado não pôde ser desfeito.
  const fatal = `compensação de ${reply.step} falhou: ${result.message}`;
  await finishStep(tx, reply.sagaId, reply.step, "failed", row.output, now, result.message, {
    compensationAttempts: attempts,
  });
  await writeSaga(tx, reply.sagaId, {
    status: "failed",
    lastError: fatal,
    lockedBy: null,
    leaseUntil: null,
    finishedAt: now,
    updatedAt: now,
  });
  logger.error("saga precisa de intervenção manual", { sagaId: reply.sagaId, step: reply.step, error: result.message });
}

/**
 * Resposta da consulta de status (o prazo do passo venceu). Quem interpreta é
 * o próprio passo (`status.resolve`): o comando terminou (vale como resposta),
 * se perdeu (reenvia) ou ainda está andando (espera o prazo novo).
 */
async function applyStatusReply(tx: Transaction, reply: StepReply, row: SagaStepRow, now: Date): Promise<boolean> {
  // A consulta falhou do outro lado: o prazo segue valendo e a próxima
  // reconciliação pergunta de novo.
  if (!reply.result.ok) return false;
  const remote = await loadRemoteStep(tx, reply.sagaId, reply.step, row);
  if (!remote?.step.status) return false;

  const resolution = remote.step.status.resolve(reply.result.output, reply.phase);
  logger.info("consulta de status de passo remoto", {
    sagaId: reply.sagaId,
    step: reply.step,
    phase: reply.phase,
    outcome: resolution.outcome,
  });

  const counted = reply.phase === "invoke" ? row.attempts : row.compensationAttempts;
  switch (resolution.outcome) {
    case "succeeded":
      await applyResult(tx, reply, row, { ok: true, output: resolution.output, attempts: 0 }, counted, now);
      return true;
    case "failed":
      await applyResult(
        tx,
        reply,
        row,
        { ok: false, code: resolution.code, message: resolution.message, attempts: 0 },
        counted,
        now,
      );
      return true;
    case "unknown": {
      // O comando nunca chegou (ou se perdeu): manda de novo. É idempotente
      // pela chave, então se ele estiver só atrasado não há efeito duplicado.
      const request = remote.requestFor(reply.phase);
      if (request) {
        await dispatchStepRequest(tx, {
          sagaId: reply.sagaId,
          step: reply.step,
          phase: reply.phase,
          request,
          maxAttempts: remote.maxAttempts,
        });
      }
      return false;
    }
    case "in-progress":
      return false;
  }
}

/** Definição do passo remoto + contexto para remontar o comando (reenvio, consulta). */
async function loadRemoteStep(executor: Executor, sagaId: string, stepName: string, row: SagaStepRow) {
  const saga = await executor.query.sagas.findFirst({ where: eq(sagas.id, sagaId) });
  if (!saga) return null;
  const definition = getSagaDefinition(saga.type, saga.definitionVersion);
  const step = definition?.steps.find((candidate) => candidate.name === stepName);
  if (!definition || !step || !isRemoteStep(step)) return null;

  const ctx: StepContext<never> = {
    sagaId,
    correlationId: saga.correlationId,
    payload: definition.parsePayload(saga.payload) as never,
    context: (saga.context ?? {}) as Context,
    attempt: row.attempts + 1,
  };
  const remoteStep = step as RemoteSagaStep<never>;
  return {
    saga,
    step: remoteStep,
    ctx,
    maxAttempts: stepMaxAttempts(definition, step),
    requestFor: (phase: StepPhase) =>
      phase === "invoke" ? remoteStep.request(ctx) : remoteStep.compensateRequest?.(ctx),
  };
}

/**
 * Passos remotos `waiting` com o prazo vencido — o comando morreu na DLQ, a
 * resposta se perdeu, ou o outro serviço está fora. Para cada um: pergunta o
 * status (ou, sem consulta, reenvia o comando) e dobra o prazo, até 30 min.
 * Chamado pela reconciliação. Devolve quantos passos foram cobrados.
 */
export async function checkOverdueRemoteSteps(now: Date, limit = 50): Promise<number> {
  const overdue = await db
    .select({ sagaId: sagaSteps.sagaId, name: sagaSteps.name, sagaStatus: sagas.status })
    .from(sagaSteps)
    .innerJoin(sagas, eq(sagas.id, sagaSteps.sagaId))
    .where(
      and(
        eq(sagaSteps.status, "waiting"),
        lt(sagaSteps.deadlineAt, now),
        inArray(sagas.status, ["running", "compensating"]),
      ),
    )
    .orderBy(asc(sagaSteps.deadlineAt))
    .limit(limit);

  let checked = 0;
  for (const candidate of overdue) {
    const sent = await db.transaction(async (tx) => {
      // Relê travando: a resposta pode ter chegado entre a busca e aqui, e
      // outro reconciliador pode estar no mesmo passo.
      const [row] = await tx
        .select()
        .from(sagaSteps)
        .where(
          and(
            eq(sagaSteps.sagaId, candidate.sagaId),
            eq(sagaSteps.name, candidate.name),
            eq(sagaSteps.status, "waiting"),
            lt(sagaSteps.deadlineAt, now),
          ),
        )
        .for("update", { skipLocked: true });
      if (!row) return false;
      const remote = await loadRemoteStep(tx, candidate.sagaId, candidate.name, row);
      if (!remote) return false;

      // Enquanto há passo esperando, ninguém compensa por cima (invariante 5):
      // saga compensando com passo `waiting` está esperando o desfazer dele.
      const phase: StepPhase = candidate.sagaStatus === "compensating" ? "compensate" : "invoke";
      const status = remote.step.status;
      const request = status ? status.request(remote.ctx, phase) : remote.requestFor(phase);
      if (!request) return false;

      await dispatchStepRequest(tx, {
        sagaId: candidate.sagaId,
        step: candidate.name,
        phase,
        request,
        maxAttempts: remote.maxAttempts,
        kind: status ? "status" : "command",
      });
      const checks = row.statusChecks + 1;
      const timeoutMs = remote.step.timeoutMs ?? MAX_STEP_DEADLINE_MS;
      await tx
        .update(sagaSteps)
        .set({
          statusChecks: checks,
          deadlineAt: new Date(now.getTime() + Math.min(timeoutMs * 2 ** checks, MAX_STEP_DEADLINE_MS)),
        })
        .where(and(eq(sagaSteps.sagaId, candidate.sagaId), eq(sagaSteps.name, candidate.name)));
      logger.warn("passo remoto sem resposta no prazo", {
        sagaId: candidate.sagaId,
        step: candidate.name,
        phase,
        checks,
        action: status ? "consulta de status" : "reenvio do comando",
      });
      return true;
    });
    if (sent) checked += 1;
  }
  return checked;
}
