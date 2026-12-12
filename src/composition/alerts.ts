/**
 * Saúde da operação e alerta por e-mail.
 *
 * `readOperationalHealth` é a leitura que o painel de orquestração mostra
 * (`lib/data/orchestration.ts` só põe o cache do request por cima).
 * `checkOperationalAlerts` é o que o cron da fila (`/api/cron/fila`) roda a
 * cada chamada: os alertas CRÍTICOS viram e-mail para quem opera, pela
 * outbox, como os outros e-mails — no máximo um por tipo de alerta por dia
 * (a deduplicação é a `dedupe_key` da notificação, então é idempotente
 * mesmo com duas chamadas ao mesmo tempo).
 *
 * Destinatário: `OPS_ALERT_TO`, ou, sem ela, `SERVICE_ALERT_TO` (quem já
 * recebe os pedidos de orçamento). Sem nenhuma das duas, o alerta fica só no
 * painel.
 *
 * Limite honesto: o e-mail passa pelo RabbitMQ. Com o broker fora, o aviso
 * fica na outbox e só sai quando ele voltar (com a hora em que foi detectado).
 */

import { latestPaymentReconciliation } from "@/application/payment-reconciliation";
import { db } from "@/db";
import { readAssistantBudget } from "@/lib/assistant/budget";
import { createLogger } from "@/lib/logger";
import {
  alertDay,
  computeAlerts,
  criticalAlerts,
  DEFAULT_THRESHOLDS,
  HEALTH_WINDOWS,
  type Alert,
  type HealthWindow,
} from "@/lib/observability";
import { getQueueMetrics } from "@/queue/metrics";
import { getSagaMetrics } from "@/saga/metrics";
import { sendOperationalAlert } from "@/services/notifications";
import { rootCauseMessage } from "@/shared/errors";
import { ALL_OUTBOXES, ALL_QUEUES } from "./worker";

const logger = createLogger("alertas");

/**
 * Métricas de saga e fila numa janela + os alertas que saem delas, da última
 * conciliação entre pagamentos e pedidos (que o painel também resume) e do
 * teto diário do assistente (o que segura a conta do provedor do modelo).
 */
export async function readOperationalHealth(window: HealthWindow = "24h", now: Date = new Date()) {
  const [sagaMetrics, queueMetrics, reconciliation, assistantBudget] = await Promise.all([
    getSagaMetrics(db, { since: new Date(now.getTime() - HEALTH_WINDOWS[window].ms), now }),
    getQueueMetrics(db, { queues: ALL_QUEUES, now, outboxes: ALL_OUTBOXES }),
    latestPaymentReconciliation(),
    readAssistantBudget(),
  ]);
  const alerts = computeAlerts(
    queueMetrics,
    {
      stuck: sagaMetrics.stuck,
      overdueRemote: sagaMetrics.overdueRemote,
      failed: sagaMetrics.byStatus.failed ?? 0,
      halted: sagaMetrics.byStatus.halted ?? 0,
    },
    DEFAULT_THRESHOLDS,
    {
      reconciliation: reconciliation ? { discrepancies: reconciliation.findings } : null,
      assistant: assistantBudget,
    },
  );
  return { window, sagas: sagaMetrics, queue: queueMetrics, reconciliation, alerts };
}

export function opsAlertRecipient(env: Record<string, string | undefined> = process.env): string | null {
  return env.OPS_ALERT_TO?.trim() || env.SERVICE_ALERT_TO?.trim() || null;
}

export type AlertMailReport = {
  /** Tipos de alerta crítico vistos nesta rodada. */
  critical: string[];
  /** Os que viraram e-mail agora. */
  notified: string[];
  /** Os que já tinham saído hoje (deduplicados). */
  alreadyNotified: string[];
  /** Sem destinatário configurado: nada é gravado. */
  withoutRecipient: boolean;
};

/** Grava (na outbox) o e-mail de cada alerta crítico que ainda não saiu hoje. */
export async function notifyCriticalAlerts(
  alerts: Alert[],
  options: { now?: Date; recipient?: string | null } = {},
): Promise<AlertMailReport> {
  const now = options.now ?? new Date();
  const recipient = options.recipient === undefined ? opsAlertRecipient() : options.recipient;
  const critical = criticalAlerts(alerts);
  const report: AlertMailReport = {
    critical: critical.map((alert) => alert.id),
    notified: [],
    alreadyNotified: [],
    withoutRecipient: !recipient,
  };
  if (!recipient || critical.length === 0) return report;

  const day = alertDay(now);
  for (const alert of critical) {
    // Transação: notificação gravada ⇔ entrega na outbox. Sem ela, uma queda
    // entre os dois deixaria a notificação sem entrega, e a deduplicação
    // impediria a de amanhã de corrigir isso hoje.
    const { duplicate } = await db.transaction((tx) =>
      sendOperationalAlert(tx, {
        recipient,
        alertId: alert.id,
        day,
        title: alert.title,
        detail: alert.detail,
        detectedAt: now,
      }),
    );
    (duplicate ? report.alreadyNotified : report.notified).push(alert.id);
  }
  if (report.notified.length > 0) {
    logger.warn("alerta crítico da operação: e-mail na fila", { alerts: report.notified });
  }
  return report;
}

/**
 * Uma rodada do cron: lê a saúde (janela de 7 dias, para uma saga parada
 * continuar lembrando por uma semana, uma vez por dia) e manda o que for
 * crítico. Nunca lança: o cron segue para o dreno, que é quem entrega.
 */
export async function checkOperationalAlerts(
  options: { now?: Date; recipient?: string | null } = {},
): Promise<AlertMailReport | { error: string }> {
  try {
    const { alerts } = await readOperationalHealth("7d", options.now);
    return await notifyCriticalAlerts(alerts, options);
  } catch (error) {
    logger.error("alertas da operação: a verificação falhou", { error: rootCauseMessage(error) });
    return { error: rootCauseMessage(error) };
  }
}
