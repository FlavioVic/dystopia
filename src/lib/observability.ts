import type { QueueMetrics } from "@/queue/metrics";
import type { SagaMetrics } from "@/saga/metrics";
import type { Discrepancy } from "./domain/payment-reconciliation";

/**
 * Regras de alerta da operação, como função pura (testável sem banco).
 *
 * Alertam sobre o SISTEMA, não sobre o negócio: pagamento recusado vira saga
 * compensada, e isso é a saga funcionando — com o modo demonstração ligado
 * seria ruído o dia inteiro. O que alerta é o que exige alguém agir — e
 * dinheiro no lugar errado (a conciliação entre pagamentos e pedidos).
 */

export type AlertLevel = "critical" | "warning";

export type Alert = {
  id:
    | "dead-letter"
    | "compensation-failed"
    | "halted-sagas"
    | "remote-overdue"
    | "broker-down"
    | "outbox-down"
    | "outbox-lag"
    | "stuck-sagas"
    | "charge-without-order"
    | "order-without-charge"
    | "charge-stuck"
    | "assistant-budget"
    | "assistant-budget-near";
  level: AlertLevel;
  title: string;
  detail: string;
};

/**
 * Uso do teto diário do assistente (`lib/assistant/budget.ts`). `null` quando
 * não há janela aberta (ninguém conversou nas últimas 24 h, ou ele está desligado).
 */
export type AssistantBudgetUsage = { used: number; limit: number; resetsInSeconds: number };

/** A partir desta fração do teto, o painel avisa (antes do crítico, que é o teto). */
export const ASSISTANT_BUDGET_WARNING_RATIO = 0.8;

export type AlertThresholds = {
  /** Mensagem esperando publicação mais que isso = relay parado ou broker fora. */
  outboxLagMs: number;
};

export const DEFAULT_THRESHOLDS: AlertThresholds = { outboxLagMs: 60_000 };

export const HEALTH_WINDOWS = {
  "24h": { label: "24 h", ms: 24 * 60 * 60_000 },
  "7d": { label: "7 dias", ms: 7 * 24 * 60 * 60_000 },
} as const;
export type HealthWindow = keyof typeof HEALTH_WINDOWS;

/** Janela vinda da URL (`?janela=`); qualquer outra coisa cai no padrão. */
export function parseHealthWindow(raw: unknown): HealthWindow {
  return raw === "7d" ? "7d" : "24h";
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

export function formatDuration(ms: number | null): string {
  if (ms == null) return "—";
  if (ms < 1_000) return `${ms} ms`;
  if (ms < 60_000) return `${(ms / 1_000).toFixed(1).replace(".", ",")} s`;
  if (ms < 3_600_000) return `${Math.floor(ms / 60_000)} min`;
  return `${Math.floor(ms / 3_600_000)} h`;
}

/** O que vira e-mail para quem opera: só o crítico. Os avisos ficam no painel. */
export function criticalAlerts(alerts: Alert[]): Alert[] {
  return alerts.filter((alert) => alert.level === "critical");
}

/** Fuso de quem opera: o "dia" do alerta é o do calendário de quem recebe o e-mail. */
export const OPERATIONS_TIME_ZONE = "America/Sao_Paulo";

/** Dia (AAAA-MM-DD) de um instante no fuso de quem opera — a chave do "um e-mail por dia". */
export function alertDay(now: Date): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: OPERATIONS_TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}

/** A última conciliação terminada (null = ainda não rodou). */
export type ReconciliationInput = { discrepancies: Pick<Discrepancy, "kind" | "orderNumber">[] } | null;

const RECONCILIATION_ALERTS = [
  {
    kind: "charge_without_order",
    id: "charge-without-order",
    title: (n: number) => `${plural(n, "cobrança aprovada", "cobranças aprovadas")} sem pedido válido`,
    detail:
      "Pagamentos tem o dinheiro e o pedido não ficou com a loja (cancelado, reembolsado à mão, inexistente ou checkout desfeito). Confira e use Estornar no pedido.",
  },
  {
    kind: "order_without_charge",
    id: "order-without-charge",
    title: (n: number) => `${plural(n, "pedido pago", "pedidos pagos")} sem cobrança aprovada`,
    detail: "O pedido conta como pago e pagamentos não tem a cobrança aprovada. Não despache antes de conferir.",
  },
  {
    kind: "charge_stuck",
    id: "charge-stuck",
    title: (n: number) => `${plural(n, "cobrança", "cobranças")} sem resultado há mais de 30 min`,
    detail:
      "Ninguém sabe se o provedor cobrou. A saga do pedido pergunta o status sozinha; se não resolve, confira no provedor.",
  },
] as const;

export function computeAlerts(
  queue: Pick<QueueMetrics, "dead" | "broker" | "outbox" | "outboxesDown">,
  sagas: Pick<SagaMetrics, "stuck" | "overdueRemote"> & { failed: number; halted: number },
  thresholds: AlertThresholds = DEFAULT_THRESHOLDS,
  extra: {
    /** A última conciliação entre pagamentos e pedidos (`null` = ainda não rodou). */
    reconciliation?: ReconciliationInput;
    /** Uso do teto diário do assistente (`null` = sem janela aberta). */
    assistant?: AssistantBudgetUsage | null;
  } = {},
): Alert[] {
  const { reconciliation = null, assistant = null } = extra;
  const alerts: Alert[] = [];

  if (sagas.halted > 0) {
    alerts.push({
      id: "halted-sagas",
      level: "critical",
      title: `${plural(sagas.halted, "saga parada", "sagas paradas")} depois do pagamento`,
      detail:
        "O pagamento (ou o estorno) foi aprovado e um passo seguinte não andou. Nada é estornado sozinho: corrija a causa e use Retomar — ou, no checkout parado, Estornar e cancelar.",
    });
  }

  if (sagas.failed > 0) {
    alerts.push({
      id: "compensation-failed",
      level: "critical",
      title: `${plural(sagas.failed, "saga", "sagas")} com compensação falha`,
      detail:
        "Algo foi aplicado e não pôde ser desfeito. Corrija a causa (estoque travado, serviço fora) e use Desfazer de novo em Orquestração.",
    });
  }

  for (const rule of RECONCILIATION_ALERTS) {
    const found = reconciliation?.discrepancies.filter((item) => item.kind === rule.kind) ?? [];
    if (found.length === 0) continue;
    const sample = found.slice(0, 3).map((item) => item.orderNumber ?? "pedido inexistente");
    const more = found.length > sample.length ? ` e mais ${found.length - sample.length}` : "";
    alerts.push({
      id: rule.id,
      level: "critical",
      title: rule.title(found.length),
      detail: `${rule.detail} ${sample.join(", ")}${more}.`,
    });
  }

  if (sagas.overdueRemote > 0) {
    alerts.push({
      id: "remote-overdue",
      level: "critical",
      title: `${plural(sagas.overdueRemote, "saga esperando", "sagas esperando")} outro serviço além do prazo`,
      detail:
        "A saga perguntou o status várias vezes e não veio resposta. O processo de pagamentos está de pé? A fila dele anda?",
    });
  }

  if (queue.broker.status === "down") {
    alerts.push({
      id: "broker-down",
      level: "critical",
      title: "RabbitMQ inacessível",
      detail: "Nada se perde — as mensagens esperam na outbox —, mas nada anda até o broker voltar.",
    });
  }

  if (queue.outboxesDown.length > 0) {
    const names = queue.outboxesDown.map((down) => down.name).join(", ");
    alerts.push({
      id: "outbox-down",
      level: "critical",
      title: `${queue.outboxesDown.length === 1 ? "Banco da outbox" : "Bancos das outboxes"} ${names} sem resposta`,
      detail:
        "O que esse banco grava não chega ao broker, e o serviço dele não trabalha. As outras outboxes seguem publicando. Confira a URL de conexão dele e se está de pé.",
    });
  }

  if (queue.dead > 0) {
    alerts.push({
      id: "dead-letter",
      level: "critical",
      title: `${plural(queue.dead, "mensagem", "mensagens")} na DLQ`,
      detail:
        "Esgotaram as tentativas ou falharam de forma permanente. Veja o erro e reprocesse depois de corrigir a causa.",
    });
  }

  // Crítico, e não aviso: o assistente está desligado para todo mundo até a
  // janela virar, e só uma pessoa decide se é visita de verdade (subir o
  // teto) ou abuso (o teto já está segurando a conta do provedor).
  if (assistant && assistant.used >= assistant.limit) {
    alerts.push({
      id: "assistant-budget",
      level: "critical",
      title: `Assistente no teto do dia: ${assistant.limit} mensagens`,
      detail: `Até o teto virar (em ${formatDuration(assistant.resetsInSeconds * 1_000)}), o assistente responde que volta mais tarde, sem chamar o provedor. Visita de verdade: suba ASSISTANT_DAILY_BUDGET. Abuso: o teto já está segurando a conta.`,
    });
  } else if (assistant && assistant.used >= Math.ceil(assistant.limit * ASSISTANT_BUDGET_WARNING_RATIO)) {
    // Aviso, sem e-mail: ainda dá para decidir com calma, antes de o
    // assistente desligar para todo mundo.
    const left = assistant.limit - assistant.used;
    alerts.push({
      id: "assistant-budget-near",
      level: "warning",
      title: `Assistente perto do teto do dia: ${assistant.used} de ${assistant.limit} mensagens`,
      detail: `${plural(left, "mensagem resta", "mensagens restam")} até o teto virar (em ${formatDuration(assistant.resetsInSeconds * 1_000)}). Visita de verdade: suba ASSISTANT_DAILY_BUDGET antes que acabe.`,
    });
  }

  if (queue.outbox.pending > 0 && queue.outbox.oldestPendingAgeMs > thresholds.outboxLagMs) {
    alerts.push({
      id: "outbox-lag",
      level: "warning",
      title: `Outbox atrasada: mensagem esperando publicação há ${formatDuration(queue.outbox.oldestPendingAgeMs)}`,
      detail: "O relay não está publicando — o worker está rodando e o broker aceita conexão?",
    });
  }

  if (sagas.stuck > 0) {
    alerts.push({
      id: "stuck-sagas",
      level: "warning",
      title: `${plural(sagas.stuck, "saga", "sagas")} sem progresso no meio do caminho`,
      detail: "Sem progresso há mais de 5 min. A reconciliação reenfileira; se persistir, investigue.",
    });
  }

  return alerts;
}
