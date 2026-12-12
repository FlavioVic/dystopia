/**
 * Consumidor dos comandos de pagamento — a "borda" do serviço quando ele roda
 * como processo próprio (`npm run worker:payments`, fila `payments`).
 *
 * Cada comando roda numa transação que grava o efeito E a resposta (outbox):
 * não existe cobrança sem aviso para quem pediu, nem aviso sem cobrança.
 *
 * Retry é daqui: falha transitória (gateway fora, timeout) é relançada e a
 * fila devolve o comando pela fila de espera com backoff, contando a
 * tentativa. Na ÚLTIMA tentativa não relança: responde com falha — quem pediu
 * não pode ficar esperando para sempre por um comando que morreu na DLQ.
 * A cobrança é a exceção (`handleAuthorize`): ela só responde falha quando é
 * certo que nada foi cobrado; senão a consulta de status decide.
 * Reentrega do mesmo comando é segura: `idempotency_key` no banco e no Stripe.
 */

import type { MessageHandler, QueueMessage } from "@/queue";
import { readReplyTo, sendReply, type ReplyTo } from "@/queue/reply";
import { errorCode, errorMessage, isRetryable, PermanentError } from "@/shared/errors";
import {
  isPaymentMethod,
  isPaymentToken,
  isTestPaymentScenario,
  LEDGER_MAX_PAGE,
  PAYMENT_AUTHORIZE,
  PAYMENT_LEDGER,
  PAYMENT_REFUND,
  PAYMENT_STATUS,
  type AuthorizeCommand,
  type AuthorizeReply,
  type LedgerCommand,
  type RefundCommand,
  type RefundReply,
  type StatusCommand,
  type StatusReply,
  TEST_PAYMENT_TOKENS,
} from "./contract";
import { paymentsDb, type PaymentsTransaction } from "./db";
import { cardProvider, type GatewayDeps } from "./gateway";
import { authorizePayment, checkPaymentStatus, listLedger, refundPayment, type AuthorizeOutcome } from "./index";

export { cardProvider };

/**
 * Handlers que o processo de pagamentos registra no worker. `deps` troca o
 * provedor (os testes injetam um Stripe falso); sem ele, vale o ambiente.
 */
export function createPaymentHandlers(deps?: GatewayDeps): Record<string, MessageHandler> {
  return {
    [PAYMENT_AUTHORIZE]: (message) => handleAuthorize(message, deps),
    [PAYMENT_REFUND]: (message) =>
      handle(message, parseRefund, async (tx, command): Promise<RefundReply> => refundPayment(tx, command, deps)),
    [PAYMENT_STATUS]: (message) => handleStatus(message, deps),
    [PAYMENT_LEDGER]: (message) => handle(message, parseLedger, (tx, command) => listLedger(tx, command)),
  };
}

export const paymentHandlers = createPaymentHandlers();

/**
 * Cobrança. Não cabe no `handle` genérico (uma transação só): ela é
 * registrada `pending` num commit próprio ANTES do provedor, o provedor é
 * chamado fora de transação e o resultado commita junto com a resposta — tudo
 * em `authorizePayment`, que também decide quando é recusa. O erro que chega
 * aqui é "resultado ainda desconhecido" (outra tentativa cobrando agora,
 * provedor processando ou sem responder, banco fora no meio): volta para a
 * fila e, esgotado, vai para a DLQ — sem resposta. Quem pediu pergunta o
 * status quando o prazo vencer. Nunca vira resposta de falha: para quem
 * pediu, falha é desfazer o pedido de um cliente que pode ter sido cobrado.
 */
async function handleAuthorize(message: QueueMessage, deps: GatewayDeps | undefined): Promise<void> {
  const replyTo = readReplyTo(message.payload);
  if (!replyTo) throw new PermanentError("invalid_command", `comando ${message.type} sem replyTo`);

  let command: AuthorizeCommand;
  try {
    command = parseAuthorize(message.payload);
  } catch (error) {
    // Comando torto não chega ao provedor: recusar é seguro.
    await replyFailure(replyTo, message, error);
    return;
  }

  await authorizePayment(
    paymentsDb,
    { ...command, attempt: message.attempt },
    {
      deps,
      finalAttempt: message.attempt >= message.maxAttempts,
      respond: (tx, outcome) => sendReply(tx, replyTo, toReplyResult(outcome, message.attempt)),
    },
  );
}

/**
 * Consulta de status. Fora do `handle` genérico porque pode perguntar ao
 * provedor (HTTP), e isso não fica dentro de transação aberta; o que ela
 * registrar commita junto com a resposta (ver `checkPaymentStatus`).
 */
async function handleStatus(message: QueueMessage, deps: GatewayDeps | undefined): Promise<void> {
  const replyTo = readReplyTo(message.payload);
  if (!replyTo) throw new PermanentError("invalid_command", `comando ${message.type} sem replyTo`);
  try {
    const command = parseStatus(message.payload);
    await checkPaymentStatus(paymentsDb, command.idempotencyKey, {
      deps,
      respond: (tx, reply: StatusReply) =>
        sendReply(tx, replyTo, { ok: true, output: reply, attempts: message.attempt }),
    });
  } catch (error) {
    if (isRetryable(error) && message.attempt < message.maxAttempts) throw error;
    // Consulta que falhou não decide nada: quem perguntou mantém o prazo e pergunta de novo.
    await replyFailure(replyTo, message, error);
  }
}

function toReplyResult(outcome: AuthorizeOutcome, attempts: number) {
  return outcome.ok
    ? { ok: true as const, output: outcome.reply satisfies AuthorizeReply, attempts }
    : { ok: false as const, code: outcome.code, message: outcome.message, attempts };
}

async function handle<TCommand, TReply extends Record<string, unknown>>(
  message: QueueMessage,
  parse: (payload: Record<string, unknown>) => TCommand,
  run: (tx: PaymentsTransaction, command: TCommand) => Promise<TReply>,
): Promise<void> {
  const replyTo = readReplyTo(message.payload);
  // Sem endereço não há a quem responder: erro de quem montou o comando, que
  // retry não conserta — direto para DLQ (alerta no painel).
  if (!replyTo) throw new PermanentError("invalid_command", `comando ${message.type} sem replyTo`);

  try {
    const command = parse(message.payload);
    // Efeito e resposta no banco de PAGAMENTOS, na mesma transação: a
    // resposta sai pela outbox dele, publicada pelo relay deste processo.
    await paymentsDb.transaction(async (tx) => {
      const output = await run(tx, command);
      await sendReply(tx, replyTo, { ok: true, output, attempts: message.attempt });
    });
  } catch (error) {
    if (isRetryable(error) && message.attempt < message.maxAttempts) throw error;
    await replyFailure(replyTo, message, error);
  }
}

async function replyFailure(replyTo: ReplyTo, message: QueueMessage, error: unknown): Promise<void> {
  await sendReply(paymentsDb, replyTo, {
    ok: false,
    code: errorCode(error),
    message: errorMessage(error),
    attempts: message.attempt,
  });
}

// ---------------------------------------------------------------------------
// Validação dos comandos (o payload vem do banco, sem tipo em runtime)
// ---------------------------------------------------------------------------

function invalid(type: string, field: string): PermanentError {
  return new PermanentError("invalid_command", `Comando ${type} inválido: ${field}.`);
}

function parseAuthorize(payload: Record<string, unknown>): AuthorizeCommand {
  const { orderId, method, amountCents, idempotencyKey } = payload;
  if (typeof orderId !== "string") throw invalid(PAYMENT_AUTHORIZE, "orderId");
  if (!isPaymentMethod(method)) throw invalid(PAYMENT_AUTHORIZE, "method");
  if (typeof amountCents !== "number" || !Number.isInteger(amountCents))
    throw invalid(PAYMENT_AUTHORIZE, "amountCents");
  if (typeof idempotencyKey !== "string") throw invalid(PAYMENT_AUTHORIZE, "idempotencyKey");
  const paymentToken = legacyToken(payload) ?? payload.paymentToken;
  if (paymentToken !== undefined && !isPaymentToken(paymentToken)) throw invalid(PAYMENT_AUTHORIZE, "paymentToken");
  return { orderId, method, amountCents, idempotencyKey, ...(paymentToken ? { paymentToken } : {}) };
}

/**
 * Comando gravado antes do token existir (`mode`, `cardPaymentMethodId`) e
 * ainda na fila no deploy: vira o token equivalente.
 */
function legacyToken(payload: Record<string, unknown>): string | undefined {
  const { mode, cardPaymentMethodId } = payload;
  if (isTestPaymentScenario(mode) && mode !== "approve") return TEST_PAYMENT_TOKENS[mode];
  return typeof cardPaymentMethodId === "string" ? cardPaymentMethodId : undefined;
}

function parseRefund(payload: Record<string, unknown>): RefundCommand {
  const { orderId, idempotencyKey, requireCharge } = payload;
  if (typeof orderId !== "string") throw invalid(PAYMENT_REFUND, "orderId");
  if (typeof idempotencyKey !== "string") throw invalid(PAYMENT_REFUND, "idempotencyKey");
  if (requireCharge !== undefined && typeof requireCharge !== "boolean") throw invalid(PAYMENT_REFUND, "requireCharge");
  return { orderId, idempotencyKey, ...(requireCharge ? { requireCharge } : {}) };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function parseLedger(payload: Record<string, unknown>): LedgerCommand {
  const { since, after, limit } = payload;
  if (since !== undefined && (typeof since !== "string" || Number.isNaN(Date.parse(since)))) {
    throw invalid(PAYMENT_LEDGER, "since");
  }
  if (after !== undefined && (typeof after !== "string" || !UUID.test(after))) throw invalid(PAYMENT_LEDGER, "after");
  if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > LEDGER_MAX_PAGE) {
    throw invalid(PAYMENT_LEDGER, "limit");
  }
  return { ...(since ? { since } : {}), ...(after ? { after } : {}), limit };
}

function parseStatus(payload: Record<string, unknown>): StatusCommand {
  const { idempotencyKey } = payload;
  if (typeof idempotencyKey !== "string") throw invalid(PAYMENT_STATUS, "idempotencyKey");
  return { idempotencyKey };
}
