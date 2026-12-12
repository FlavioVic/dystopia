import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { requireAdmin } from "@/lib/data/auth";
import { getAdminOrder } from "@/lib/data/admin";
import { OrderStatusForm } from "@/components/admin/OrderStatusForm";
import { RefundButton } from "@/components/admin/RefundButton";
import { SagaResumeButton } from "@/components/admin/SagaResumeButton";
import { SagaTimeline } from "@/components/admin/SagaTimeline";
import { getSagaForOrder } from "@/lib/data/orchestration";
import { formatPriceCents, paymentMethodLabel } from "@/lib/format";
import {
  isOrderStatus,
  manualStatusLock,
  ORDER_STATUS_LABELS,
  orderStatusClass,
  refundBlock,
  refundReturnsGoods,
  type OrderStatus,
} from "@/lib/domain/order-status";
import { REFUND_SAGA_TYPE } from "@/saga/definitions/refund";
import { SAGA_STATUS_LABELS, sagaStatusClass } from "@/lib/saga-ui";

export const metadata: Metadata = { title: "Pedido · Admin" };

export default async function AdminOrderDetail(props: PageProps<"/admin/pedidos/[orderNumber]">) {
  await requireAdmin();
  const { orderNumber } = await props.params;
  const order = await getAdminOrder(orderNumber);
  if (!order) notFound();

  const [saga, refund] = await Promise.all([
    getSagaForOrder(orderNumber),
    getSagaForOrder(orderNumber, REFUND_SAGA_TYPE),
  ]);
  const status = isOrderStatus(order.status) ? order.status : null;
  // As mesmas regras que o servidor aplica ao salvar e ao estornar: a tela só explica.
  const statusLock = status ? manualStatusLock(status, saga?.status ?? null, refund?.status ?? null) : null;
  const canRefund = status != null && !refund && refundBlock(status, saga?.status ?? null) == null;
  const haltedCheckout = saga?.status === "halted";
  // Resumo que o pedido guardou da resposta da cobrança (pagamentos tem banco próprio).
  const payment = order.paymentMethod
    ? { method: order.paymentMethod, status: order.paymentStatus ?? "paid", provider: order.paymentProvider ?? "—" }
    : null;

  return (
    <div>
      <Link href="/admin/pedidos" className="text-sm text-foreground-muted hover:text-foreground">
        ← Pedidos
      </Link>

      <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <h2 className="font-mono text-lg font-bold">{order.orderNumber}</h2>
          <span className={`label whitespace-nowrap px-2 py-0.5 ${orderStatusClass(order.status)}`}>
            {ORDER_STATUS_LABELS[order.status as OrderStatus] ?? order.status}
          </span>
        </div>
        <span className="text-sm text-foreground-muted">{new Date(order.createdAt).toLocaleString("pt-BR")}</span>
      </div>

      <div className="mt-5 grid gap-5 lg:grid-cols-2">
        <div className="rounded-xl border border-border bg-background-elevated p-4">
          <h3 className="label text-foreground-muted">Atualizar status</h3>
          <div className="mt-3">
            <OrderStatusForm orderId={order.id} current={order.status} lockedReason={statusLock} />
          </div>
        </div>

        <div className="rounded-xl border border-border bg-background-elevated p-4">
          <h3 className="label text-foreground-muted">Orquestração (saga)</h3>
          <div className="mt-3">
            {saga ? (
              <SagaTimeline
                showErrors
                steps={saga.steps.map((step) => ({
                  id: step.id,
                  name: step.name,
                  status: step.status,
                  attempts: step.attempts,
                  error: step.error,
                }))}
              />
            ) : (
              <p className="text-sm text-foreground-muted">Pedido anterior à orquestração (sem saga registrada).</p>
            )}
          </div>
        </div>
      </div>

      {refund || canRefund ? (
        <div className="mt-5 rounded-xl border border-border bg-background-elevated p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="label text-foreground-muted">Estorno</h3>
            {refund ? (
              <span className={`label whitespace-nowrap px-2 py-0.5 ${sagaStatusClass(refund.status)}`}>
                {SAGA_STATUS_LABELS[refund.status] ?? refund.status}
              </span>
            ) : null}
          </div>
          {refund ? (
            <div className="mt-3">
              <SagaTimeline
                showErrors
                steps={refund.steps.map((step) => ({
                  id: step.id,
                  name: step.name,
                  status: step.status,
                  attempts: step.attempts,
                  error: step.error,
                }))}
              />
              {refund.status === "halted" ? (
                <div className="mt-3 flex flex-wrap items-center gap-3 text-sm text-foreground-muted">
                  <span>{refund.lastError}</span>
                  <SagaResumeButton sagaId={refund.id} />
                </div>
              ) : null}
            </div>
          ) : status ? (
            <div className="mt-3 flex flex-col gap-3 text-sm text-foreground-muted">
              <p>
                {haltedCheckout
                  ? "O checkout parou depois da cobrança. Estornar e cancelar devolve o pagamento, o estoque e o cupom e cancela o pedido — em vez de retomar."
                  : `Devolve o pagamento em pagamentos e então marca o pedido como reembolsado. ${refundReturnsGoods(status) ? "As unidades voltam ao estoque e o uso do cupom, ao cupom." : "A mercadoria não volta ao estoque: já saiu da loja (ou o pedido foi encerrado à mão)."} O cliente recebe um e-mail.`}
              </p>
              <RefundButton
                orderNumber={order.orderNumber}
                label={haltedCheckout ? "Estornar e cancelar" : "Estornar"}
              />
            </div>
          ) : null}
        </div>
      ) : null}

      <div className="mt-5 grid gap-5 lg:grid-cols-[1fr_18rem]">
        <div className="overflow-hidden rounded-xl border border-border">
          <ul className="divide-y divide-border">
            {order.items.map((it) => (
              <li key={it.id} className="flex items-center justify-between gap-3 px-4 py-3 text-sm">
                <span className="min-w-0">
                  <span className="line-clamp-1">{it.productNameSnapshot}</span>
                  <span className="text-xs text-foreground-muted">
                    {it.quantity} × {formatPriceCents(it.unitPriceCents)}
                  </span>
                </span>
                <span className="font-mono tabular-nums">{formatPriceCents(it.totalCents)}</span>
              </li>
            ))}
          </ul>
          <dl className="flex flex-col gap-1.5 border-t border-border px-4 py-4 text-sm">
            <div className="flex justify-between">
              <dt className="text-foreground-muted">Subtotal</dt>
              <dd className="font-mono tabular-nums">{formatPriceCents(order.subtotalCents)}</dd>
            </div>
            {order.discountCents > 0 ? (
              <div className="flex justify-between">
                <dt className="text-foreground-muted">Desconto{order.coupon ? ` (${order.coupon.code})` : ""}</dt>
                <dd className="font-mono tabular-nums text-foreground">- {formatPriceCents(order.discountCents)}</dd>
              </div>
            ) : null}
            <div className="flex justify-between">
              <dt className="text-foreground-muted">Frete</dt>
              <dd className="font-mono tabular-nums">
                {order.shippingCents === 0 ? "Grátis" : formatPriceCents(order.shippingCents)}
              </dd>
            </div>
            <div className="mt-1 flex justify-between border-t border-border pt-2 text-base font-semibold">
              <dt>Total</dt>
              <dd className="font-mono tabular-nums text-accent">{formatPriceCents(order.totalCents)}</dd>
            </div>
          </dl>
        </div>

        <aside className="flex flex-col gap-4 text-sm">
          <div className="rounded-xl border border-border p-4">
            <h3 className="label text-foreground-muted">Cliente</h3>
            <p className="mt-2 font-medium">{order.user.name}</p>
            <p className="text-foreground-muted">{order.user.email}</p>
          </div>
          <div className="rounded-xl border border-border p-4">
            <h3 className="label text-foreground-muted">Entrega</h3>
            <p className="mt-2 font-medium">{order.shippingAddress.recipientName}</p>
            <p className="text-foreground-muted">
              {order.shippingAddress.street}, {order.shippingAddress.number}
              {order.shippingAddress.complement ? ` · ${order.shippingAddress.complement}` : ""}
              <br />
              {order.shippingAddress.neighborhood} — {order.shippingAddress.city}/{order.shippingAddress.state}
              <br />
              CEP {order.shippingAddress.zipCode}
            </p>
          </div>
          <div className="rounded-xl border border-border p-4">
            <h3 className="label text-foreground-muted">Pagamento</h3>
            <p className="mt-2 font-medium">{payment ? paymentMethodLabel(payment.method) : "—"}</p>
            <p className="text-foreground-muted">{payment ? `${payment.provider} · ${payment.status}` : ""}</p>
          </div>
        </aside>
      </div>
    </div>
  );
}
