/**
 * Orquestrador de SAGA.
 *
 * Responsabilidade única: avançar UMA saga do ponto em que ela parou, um
 * passo atômico por vez, e compensar em ordem reversa quando algo falha.
 * Ele não sabe o que os passos fazem (isso é `src/saga/definitions/*`) nem
 * como a fila funciona (isso é `src/saga/runner.ts` + `src/queue`).
 *
 * Invariantes:
 * 1. **Um executor por vez**: a saga tem um *lease* (`locked_by`/`lease_until`).
 *    Quem não pega o lease recebe `busy` (com a hora em que ele vence) e vai
 *    embora. Lease vencido é liberado pela reconciliação, então worker morto
 *    não trava o fluxo. Em retry com backoff a saga SEGURA o lease até a hora
 *    do retry: mensagem duplicada que chegue antes não roda o passo cedo.
 *    **Fencing**: lease vencido não avisa quem o tinha. Um executor que sumiu
 *    além do prazo (processo pausado, rede parada) e volta não sabe que outro
 *    assumiu. Por isso toda transação de quem executa começa com `holdLease`
 *    (trava a linha da saga e confere o dono), e toda gravação avulsa filtra
 *    por `locked_by`. Quem perdeu o lease é barrado (`LeaseLostError`) e
 *    devolve `busy`, sem soltar o lease de quem assumiu.
 * 2. **Passo = transação**: `invoke()` e a gravação do log do passo
 *    (`saga_steps`) commitam juntos. Se o passo falha, nada dele fica.
 * 3. **Idempotência**: passo com log `completed` nunca roda de novo — é assim
 *    que uma retomada (retry, crash, reconciliação) não duplica efeito.
 * 4. **Tentativa contabilizada antes de executar**: um crash no meio do passo
 *    conta a tentativa, então não existe retry infinito.
 * 5. **Passo remoto estaciona**: grava `waiting` + comando na mesma transação,
 *    solta o lease e devolve `waiting`. A resposta (`applyStepReply`) é
 *    aplicada uma vez só; o próximo avanço segue de onde parou. Enquanto houver
 *    passo `waiting`, ninguém avança nem compensa por cima.
 * 6. **Depois do pivô não se desfaz**: falha definitiva num passo compensável
 *    ou no pivô desfaz o que foi aplicado; num passo retentável (depois do
 *    pivô) a saga para em `halted` e espera alguém retomar (`resumeSaga`).
 * 7. **Versão fixa**: a saga roda na versão da definição com que começou.
 * 8. **Passo remoto tem prazo**: vencido, a reconciliação pergunta o status ao
 *    outro serviço (`checkOverdueRemoteSteps`); a resposta da consulta decide —
 *    concluir, falhar, reenviar o comando (idempotente) ou esperar mais.
 *    Comando que morreu na DLQ ou resposta perdida não travam a saga.
 *
 * Módulos: este arquivo avança a saga (lease, caminho feliz, retry, `halted`);
 * `compensation.ts` desfaz; `replies.ts` aplica as respostas dos passos
 * remotos e cobra os vencidos; `store.ts` lê e grava no banco;
 * `step-rules.ts` tem as regras puras dos passos.
 */

import { randomUUID } from "node:crypto";
import { and, eq, inArray, isNull, lt, or } from "drizzle-orm";
import { db } from "@/db";
import { sagas } from "@/db/schema";
import { createLogger } from "@/lib/logger";
import { nextRunAt, type BackoffOptions } from "@/queue/backoff";
import { errorCode, errorMessage, isRetryable } from "@/shared/errors";
import { compensate } from "./compensation";
import { dispatchStepRequest } from "./messaging";
import { getSagaDefinition } from "./registry";
import { legacyFailureCode, mergeOutput, outputCode, stepMaxAttempts, type Context } from "./step-rules";
import {
  BACKOFF_HOLDER,
  finishStep,
  holdLease,
  holdUntil,
  LeaseLostError,
  loadSteps,
  markFailed,
  markWaiting,
  persistProgress,
  releaseLease,
  upsertStep,
  writeSaga,
  type SagaRow,
} from "./store";
import {
  DEFAULT_MAX_ATTEMPTS_PER_STEP,
  isRemoteStep,
  type SagaDefinition,
  type SagaStep,
  type StepContext,
} from "./types";

const logger = createLogger("saga");

export type AdvanceOutcome =
  | { status: "completed" }
  | { status: "compensated"; code: string; reason: string }
  | { status: "failed"; reason: string }
  /** Passo depois do pivô não andou: parada até alguém retomar. */
  | { status: "halted"; step: string; reason: string }
  | { status: "retry"; step: string; runAt: Date; reason: string }
  /** Passo remoto aguardando resposta: nada a fazer até ela chegar. */
  | { status: "waiting"; step: string }
  /** Outro executor (ou o backoff) segura a saga até `retryAt`. */
  | { status: "busy"; retryAt: Date }
  | { status: "settled"; sagaStatus: SagaRow["status"] }
  | { status: "not-found" };

export type AdvanceOptions = {
  /** Identificação de quem está executando (worker id ou "inline"). */
  workerId?: string;
  leaseMs?: number;
  now?: Date;
  backoff?: BackoffOptions;
};

export const DEFAULT_SAGA_LEASE_MS = 30_000;

/** Executor sem worker (testes, ferramentas de operação): um nome por chamada. */
function inlineWorkerId(): string {
  return `inline-${randomUUID().slice(0, 8)}`;
}

/** Status em que nada avança sozinho (`halted` só sai com `resumeSaga`). */
const SETTLED_STATUSES = ["completed", "compensated", "failed", "halted"] as const;

const GENERIC_FAILURE = "Não foi possível concluir.";

/** Código de falha do passo cujas tentativas acabaram sem resultado (ver `execute`). */
export const ATTEMPTS_EXHAUSTED = "attempts_exhausted";

export async function advanceSaga(sagaId: string, options: AdvanceOptions = {}): Promise<AdvanceOutcome> {
  // Cada executor tem nome próprio: é o nome que o fencing confere.
  const workerId = options.workerId ?? inlineWorkerId();
  const now = options.now ?? new Date();
  const leaseUntil = new Date(now.getTime() + (options.leaseMs ?? DEFAULT_SAGA_LEASE_MS));

  // --- 1. lease -----------------------------------------------------------
  const leased = await db
    .update(sagas)
    .set({ lockedBy: workerId, leaseUntil, updatedAt: now })
    .where(
      and(
        eq(sagas.id, sagaId),
        inArray(sagas.status, ["running", "compensating"]),
        or(isNull(sagas.leaseUntil), lt(sagas.leaseUntil, now)),
      ),
    )
    .returning();

  const saga = leased[0];
  if (!saga) {
    const existing = await db.query.sagas.findFirst({ where: eq(sagas.id, sagaId) });
    if (!existing) return { status: "not-found" };
    if ((SETTLED_STATUSES as readonly string[]).includes(existing.status)) {
      return { status: "settled", sagaStatus: existing.status };
    }
    // Backoff: a hora do retry é exata. Outro executor trabalhando: o lease é
    // só um teto (ele costuma soltar bem antes) — reolha logo.
    const retryAt = existing.lockedBy === BACKOFF_HOLDER && existing.leaseUntil ? existing.leaseUntil : now;
    return { status: "busy", retryAt };
  }

  // --- 2. definição + payload --------------------------------------------
  const definition = getSagaDefinition(saga.type, saga.definitionVersion);
  if (!definition) {
    const reason = `Saga desconhecida: ${saga.type} v${saga.definitionVersion}`;
    await markFailed(saga.id, workerId, reason, now);
    return { status: "failed", reason };
  }

  let payload: never;
  try {
    payload = definition.parsePayload(saga.payload) as never;
  } catch (error) {
    const reason = errorMessage(error);
    await markFailed(saga.id, workerId, `Payload inválido: ${reason}`, now);
    return { status: "failed", reason };
  }

  try {
    return await execute(saga, definition, payload, { ...options, workerId, now });
  } catch (error) {
    if (error instanceof LeaseLostError) {
      // O lease venceu no meio (processo pausado, rede parada) e outro
      // executor assumiu: o que este ia gravar foi barrado, e quem assumiu
      // termina. Nada a soltar — o lease não é mais deste.
      logger.warn("perdeu o lease no meio do avanço; quem assumiu segue", { sagaId: saga.id, workerId });
      return { status: "busy", retryAt: now };
    }
    // Falha fora do fluxo previsto (bug, banco fora): solta o lease para não
    // travar a saga e deixa o retry da fila cuidar.
    await releaseLease(saga.id, workerId, now);
    logger.error("falha inesperada ao avançar saga", {
      sagaId: saga.id,
      error: errorMessage(error),
    });
    throw error;
  }
}

async function execute(
  saga: SagaRow,
  definition: SagaDefinition<never>,
  payload: never,
  options: AdvanceOptions & { workerId: string; now: Date },
): Promise<AdvanceOutcome> {
  const { now } = options;
  const holder = options.workerId;
  const maxAttempts = definition.maxAttemptsPerStep ?? DEFAULT_MAX_ATTEMPTS_PER_STEP;
  const attemptsFor = (step: SagaStep<never>) => stepMaxAttempts(definition, step);
  const steps = definition.steps;

  let context: Context = (saga.context ?? {}) as Context;
  let currentStep = saga.currentStep;
  let stepRows = await loadSteps(saga.id);

  const makeCtx = (attempt: number): StepContext<never> => ({
    sagaId: saga.id,
    correlationId: saga.correlationId,
    payload,
    context,
    attempt,
  });

  // Falha definitiva de um passo (local ou remoto): marca e desfaz o que já foi aplicado.
  const beginCompensation = async (code: string, message: string): Promise<AdvanceOutcome> => {
    const reason = definition.describeFailure?.(code) ?? GENERIC_FAILURE;
    await db.transaction(async (tx) => {
      await holdLease(tx, saga.id, holder);
      await writeSaga(tx, saga.id, {
        status: "compensating",
        failureCode: code,
        lastError: `${code}: ${message}`,
        updatedAt: now,
      });
    });
    return compensate({ ...saga, status: "compensating" }, definition, payload, {
      ...options,
      reason,
      code,
      context,
      stepRows: await loadSteps(saga.id),
      maxAttempts,
    });
  };

  // Depois do pivô não há o que desfazer: o passo fica `failed` e a saga para
  // até alguém corrigir a causa e retomar.
  const halt = async (step: SagaStep<never>, code: string, message: string): Promise<AdvanceOutcome> => {
    await db.transaction(async (tx) => {
      await holdLease(tx, saga.id, holder);
      await writeSaga(tx, saga.id, {
        status: "halted",
        lastError: `${code}: ${message}`,
        lockedBy: null,
        leaseUntil: null,
        updatedAt: now,
      });
    });
    logger.error("saga parada depois do ponto sem volta — precisa de intervenção", {
      sagaId: saga.id,
      step: step.name,
      code,
    });
    return { status: "halted", step: step.name, reason: message };
  };

  // Já estava compensando (retry ou retomada de uma compensação que falhou
  // antes). O código vem de `failure_code`: `last_error` é a última falha de
  // qualquer coisa (o retry da compensação escreve lá o erro técnico dele).
  if (saga.status === "compensating") {
    const code = saga.failureCode ?? legacyFailureCode(saga.lastError);
    return compensate(saga, definition, payload, {
      ...options,
      reason: definition.describeFailure?.(code) ?? GENERIC_FAILURE,
      code,
      context,
      stepRows,
      maxAttempts,
    });
  }

  // --- caminho feliz ------------------------------------------------------
  while (currentStep < steps.length) {
    const step = steps[currentStep];
    const existing = stepRows.find((row) => row.name === step.name);

    // Passo já aplicado numa execução anterior: só reaproveita a saída.
    if (existing?.status === "completed") {
      context = mergeOutput(context, existing.output);
      currentStep += 1;
      await persistProgress(saga.id, holder, currentStep, context, now);
      continue;
    }

    const attempt = (existing?.attempts ?? 0) + 1;
    const ctx = makeCtx(attempt);

    if (step.skip?.(ctx)) {
      await db.transaction(async (tx) => {
        await holdLease(tx, saga.id, holder);
        await upsertStep(tx, saga.id, step, currentStep, attempt, now);
        await finishStep(tx, saga.id, step.name, "completed", { skipped: true }, now);
        currentStep += 1;
        await writeSaga(tx, saga.id, { currentStep, context, updatedAt: now });
      });
      stepRows = await loadSteps(saga.id);
      continue;
    }

    if (isRemoteStep(step)) {
      if (existing?.status === "waiting") {
        await releaseLease(saga.id, holder, now);
        return { status: "waiting", step: step.name };
      }

      if (existing?.status === "failed") {
        const code = outputCode(existing.output);
        if (step.kind === "retriable") return halt(step, code, existing.error ?? code);
        logger.warn("passo remoto falhou definitivamente, compensando", {
          sagaId: saga.id,
          step: step.name,
          code,
        });
        return beginCompensation(code, existing.error ?? code);
      }

      // Outbox: o passo vira `waiting` e o comando entra na fila na mesma
      // transação — ou os dois existem, ou nenhum.
      await db.transaction(async (tx) => {
        await holdLease(tx, saga.id, holder);
        await upsertStep(tx, saga.id, step, currentStep, attempt, now);
        await markWaiting(tx, saga.id, step, now);
        await dispatchStepRequest(tx, {
          sagaId: saga.id,
          step: step.name,
          phase: "invoke",
          request: step.request(ctx),
          maxAttempts: attemptsFor(step),
        });
        await writeSaga(tx, saga.id, { updatedAt: now });
      });
      await releaseLease(saga.id, holder, now);
      logger.debug("passo remoto enviado, aguardando resposta", { sagaId: saga.id, step: step.name });
      return { status: "waiting", step: step.name };
    }

    // As tentativas registradas acabaram sem resultado: cada executor contou a
    // sua antes de executar e morreu no meio (processo derrubado, banco que
    // não respondeu nem para gravar a falha). Executar de novo seria girar
    // para sempre — o passo desiste como se a última tivesse falhado.
    if (attempt > attemptsFor(step)) {
      const message = `${step.name}: ${attempt - 1} tentativas terminaram sem resultado (o executor caiu no meio).`;
      await db.transaction(async (tx) => {
        await holdLease(tx, saga.id, holder);
        await finishStep(tx, saga.id, step.name, "failed", null, new Date(), message);
      });
      logger.error("passo esgotou as tentativas sem resultado", { sagaId: saga.id, step: step.name });
      if (step.kind === "retriable") return halt(step, ATTEMPTS_EXHAUSTED, message);
      return beginCompensation(ATTEMPTS_EXHAUSTED, message);
    }

    // Tentativa é registrada ANTES de executar (invariante 4).
    await db.transaction(async (tx) => {
      await holdLease(tx, saga.id, holder);
      await upsertStep(tx, saga.id, step, currentStep, attempt, now);
    });

    try {
      const nextContext = await db.transaction(async (tx) => {
        await holdLease(tx, saga.id, holder);
        const output = await step.invoke(ctx, tx);
        const merged = mergeOutput(context, output);
        await finishStep(tx, saga.id, step.name, "completed", output ?? null, new Date());
        await writeSaga(tx, saga.id, { currentStep: currentStep + 1, context: merged, updatedAt: new Date() });
        return merged;
      });

      context = nextContext;
      currentStep += 1;
      stepRows = await loadSteps(saga.id);
      logger.debug("passo concluído", { sagaId: saga.id, step: step.name, attempt });
    } catch (error) {
      if (error instanceof LeaseLostError) throw error;
      const code = errorCode(error);
      const message = errorMessage(error);
      const canRetry = isRetryable(error) && attempt < attemptsFor(step);

      await db.transaction(async (tx) => {
        await holdLease(tx, saga.id, holder);
        await finishStep(tx, saga.id, step.name, canRetry ? "pending" : "failed", null, new Date(), message);
      });

      if (canRetry) {
        const runAt = nextRunAt(attempt, now, options.backoff);
        await holdUntil(saga.id, holder, runAt, message);
        logger.warn("passo falhou, vai tentar de novo", {
          sagaId: saga.id,
          step: step.name,
          attempt,
          code,
          runAt: runAt.toISOString(),
        });
        return { status: "retry", step: step.name, runAt, reason: message };
      }

      if (step.kind === "retriable") return halt(step, code, message);

      logger.warn("passo falhou definitivamente, compensando", {
        sagaId: saga.id,
        step: step.name,
        attempt,
        code,
      });

      return beginCompensation(code, message);
    }
  }

  await db.transaction(async (tx) => {
    await holdLease(tx, saga.id, holder);
    await writeSaga(tx, saga.id, {
      status: "completed",
      currentStep,
      context,
      lockedBy: null,
      leaseUntil: null,
      lastError: null,
      finishedAt: now,
      updatedAt: now,
    });
  });

  logger.info("saga concluída", { sagaId: saga.id, type: saga.type, correlationId: saga.correlationId });
  return { status: "completed" };
}
