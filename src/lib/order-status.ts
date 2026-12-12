export const ORDER_STATUSES = [
  "pending",
  "paid",
  "processing",
  "shipped",
  "delivered",
  "cancelled",
  "refunded",
] as const;

export type OrderStatus = (typeof ORDER_STATUSES)[number];

/**
 * Status que contam como receita: dinheiro aprovado e não devolvido. Pendente
 * ainda pode falhar; cancelado e reembolsado não ficaram com a loja.
 */
export const REVENUE_STATUSES = [
  "paid",
  "processing",
  "shipped",
  "delivered",
] as const satisfies readonly OrderStatus[];

export const ORDER_STATUS_LABELS: Record<OrderStatus, string> = {
  pending: "Pendente",
  paid: "Pago",
  processing: "Processando",
  shipped: "Enviado",
  delivered: "Entregue",
  cancelled: "Cancelado",
  refunded: "Reembolsado",
};

/** Classe de cor (Tailwind) para o badge de status. */
export function orderStatusClass(status: string): string {
  switch (status) {
    case "delivered":
    case "paid":
      return "border border-foreground text-foreground";
    case "shipped":
    case "processing":
      return "bg-foreground text-background";
    case "cancelled":
    case "refunded":
      return "bg-signal text-on-signal";
    default:
      return "border border-border-faint text-foreground-muted";
  }
}

/**
 * Máquina de estados do pedido. Status não é campo livre: o painel admin e a
 * saga passam por aqui, então "entregue → pendente" simplesmente não existe.
 */
export const ALLOWED_TRANSITIONS: Record<OrderStatus, readonly OrderStatus[]> = {
  pending: ["paid", "cancelled"],
  paid: ["processing", "shipped", "cancelled", "refunded"],
  processing: ["shipped", "cancelled", "refunded"],
  shipped: ["delivered", "refunded"],
  delivered: ["refunded"],
  cancelled: [],
  refunded: [],
};

export function isOrderStatus(value: unknown): value is OrderStatus {
  return typeof value === "string" && (ORDER_STATUSES as readonly string[]).includes(value);
}

export function canTransition(from: OrderStatus, to: OrderStatus): boolean {
  return ALLOWED_TRANSITIONS[from].includes(to);
}

/** Próximos status possíveis — usado para o select do admin não oferecer bobagem. */
export function nextStatuses(from: OrderStatus): OrderStatus[] {
  return [...ALLOWED_TRANSITIONS[from]];
}

/** Status terminal: não sai mais de lá. */
export function isTerminalStatus(status: OrderStatus): boolean {
  return ALLOWED_TRANSITIONS[status].length === 0;
}

/**
 * Mudança manual de status (painel) bloqueada? Devolve o porquê, ou `null`.
 * Enquanto a saga do checkout pode mexer no pedido, o status é dela — ela
 * confirma (pago) ou cancela (com o motivo):
 * - saga em andamento (`running`, `compensating`): espera ela terminar;
 * - saga parada (`halted`, `failed`) com o pedido ainda pendente: quem
 *   destrava é retomar a saga, não mudar o status à mão. Cancelar ali deixava
 *   o cliente cobrado sem pedido; marcar pago, pedido pago sem cobrança.
 * Recebe o status da saga como texto (o da tabela `sagas`): este módulo é
 * puro e a tela do painel usa a mesma regra para explicar o bloqueio.
 */
export function manualStatusLock(order: OrderStatus, saga: string | null): string | null {
  if (saga === "running" || saga === "compensating") {
    return "O checkout deste pedido ainda está em andamento: quem confirma ou cancela é a saga. Espere ela terminar.";
  }
  if (order === "pending" && (saga === "halted" || saga === "failed")) {
    return "A saga deste pedido parou antes de decidir o status. Retome-a em Orquestração em vez de mudar à mão.";
  }
  return null;
}

/**
 * Motivo do cancelamento em palavras de cliente, a partir do código gravado no
 * evento `cancelled` — sem vazar detalhe técnico. Fonte única: a saga usa a
 * mesma tradução no relatório dela.
 */
export function describeCancellation(code: string | null | undefined): string {
  switch (code) {
    case "out_of_stock":
      return "Um item do pedido ficou sem estoque antes da confirmação.";
    case "payment_declined":
      return "O pagamento foi recusado pela operadora.";
    case "coupon_exhausted":
      return "O cupom usado esgotou antes da confirmação.";
    case "invalid_payload":
      return "Os dados do pedido ficaram inconsistentes.";
    default:
      return "Não foi possível concluir o pedido.";
  }
}
