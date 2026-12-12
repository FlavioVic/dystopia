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
 * Enquanto uma saga pode mexer no pedido, o status é dela:
 * - checkout em andamento (`running`, `compensating`): ele confirma (pago) ou
 *   cancela (com o motivo) — espera terminar;
 * - checkout parado com o pedido ainda pendente: cancelar à mão deixava o
 *   cliente cobrado sem pedido; marcar pago, pedido pago sem cobrança. Parado
 *   em `halted` já cobrou (só para depois do pivô): retomar ou estornar e
 *   cancelar. Em `failed`, a compensação travou: desfazer de novo;
 * - estorno em andamento ou parado: é ele que leva o pedido a reembolsado.
 * Recebe o status das sagas como texto (o da tabela `sagas`): este módulo é
 * puro e a tela do painel usa a mesma regra para explicar o bloqueio.
 */
export function manualStatusLock(order: OrderStatus, saga: string | null, refund: string | null = null): string | null {
  if (saga === "running" || saga === "compensating") {
    return "O checkout deste pedido ainda está em andamento: quem confirma ou cancela é a saga. Espere ela terminar.";
  }
  if (order === "pending" && saga === "halted") {
    return "O checkout deste pedido parou depois da cobrança. Retome-o em Orquestração ou use Estornar e cancelar, em vez de mudar à mão.";
  }
  if (order === "pending" && saga === "failed") {
    return "A saga deste pedido travou desfazendo a compra. Corrija a causa e use Desfazer de novo em Orquestração, em vez de mudar à mão.";
  }
  if (refund === "running" || refund === "halted") {
    return "O estorno deste pedido está em andamento: quem muda o status é ele. Se parou, retome-o em Orquestração.";
  }
  return null;
}

/**
 * Transições que o painel não faz à mão: pedido pago virar reembolsado ou
 * cancelado só trocava o rótulo — o dinheiro ficava com a loja. Quem faz isso
 * é o estorno, que devolve o dinheiro em pagamentos antes de mudar o status.
 */
export function manualTransitionBlock(from: OrderStatus, to: OrderStatus): string | null {
  const paid = (REVENUE_STATUSES as readonly OrderStatus[]).includes(from);
  if (paid && (to === "refunded" || to === "cancelled")) {
    return `Pedido pago não vira "${ORDER_STATUS_LABELS[to]}" mudando o status: o dinheiro não voltaria. Use Estornar, que devolve o pagamento e então atualiza o pedido.`;
  }
  return null;
}

/** Próximos status que o select do painel oferece (a máquina de estados menos o que só o estorno faz). */
export function manualNextStatuses(from: OrderStatus): OrderStatus[] {
  return nextStatuses(from).filter((to) => manualTransitionBlock(from, to) == null);
}

/**
 * Dá para estornar o pedido pelo painel? Devolve o porquê de não, ou `null`.
 * Recebe o status do pedido e o da saga do checkout (`null` = pedido anterior
 * às sagas). Estorna o que foi cobrado e a saga não vai mais decidir:
 * - checkout concluído (ou sem saga) com o pedido pago, em preparo, enviado
 *   ou entregue;
 * - checkout concluído com o pedido cancelado ou reembolsado à mão — o painel
 *   antigo só trocava o status, e o dinheiro pode não ter voltado (se voltou,
 *   o estorno é idempotente no provedor);
 * - checkout parado em `halted`: só para depois da cobrança.
 */
export function refundBlock(order: OrderStatus, checkout: string | null): string | null {
  if (checkout === "running" || checkout === "compensating") {
    return "O checkout deste pedido ainda está em andamento: espere ele confirmar ou cancelar.";
  }
  if (checkout === "failed") {
    return "A compensação do checkout deste pedido travou: corrija a causa e use Desfazer de novo em Orquestração.";
  }
  if (checkout === "compensated") {
    return "O checkout deste pedido foi desfeito antes da cobrança: não há pagamento a estornar.";
  }
  if (checkout === "halted") return null;
  if ((REVENUE_STATUSES as readonly OrderStatus[]).includes(order)) return null;
  if (checkout === "completed" && (order === "cancelled" || order === "refunded")) return null;
  return "Este pedido não foi pago: não há pagamento a estornar.";
}

/**
 * A mercadoria volta para o estoque no estorno? Só se não saiu da loja:
 * despachado ou entregue, está com o cliente (devolução é outro processo).
 * Cancelado ou reembolsado à mão, quem mudou decidiu o estoque na época.
 */
export function refundReturnsGoods(order: OrderStatus): boolean {
  return order === "pending" || order === "paid" || order === "processing";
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
    case "refunded":
      return "O pedido foi cancelado pela loja e o pagamento, estornado.";
    default:
      return "Não foi possível concluir o pedido.";
  }
}
