"use server";

/**
 * Server Actions do painel admin.
 *
 * Toda função checa `role = admin` antes de escrever (`ensureAdmin`) — o
 * layout protegido não basta, Server Action é endpoint público.
 * A validação do formulário de produto fica em `@/lib/validation/product`
 * (função pura, testada) e a transição de status em `@/lib/order-status`.
 */

import { randomUUID } from "node:crypto";
import { changeOrderStatus } from "@/application/admin-orders";
import { redirect } from "next/navigation";
import { refresh } from "next/cache";
import { eq } from "drizzle-orm";
import { db } from "@/db";
import { products } from "@/db/schema";
import { getCurrentUser, isAdmin } from "@/lib/data/auth";
import { mediaStorageFromEnv } from "@/lib/media-storage";
import { IMAGE_CONTENT_TYPES, checkImageUpload } from "@/lib/product-media";
import { isOrderStatus } from "@/lib/order-status";
import { parseCouponForm } from "@/lib/validation/coupon";
import { parseProductForm } from "@/lib/validation/product";
import { parseVariantForm } from "@/lib/validation/variant";
import { requestRefund, runOperationsAfterResponse } from "@/composition/web";
import { ALL_QUEUES } from "@/composition/worker";
import { replayDeadLetters } from "@/queue/dead-letters";
import { resumeHaltedSaga, retryFailedCompensation } from "@/saga/runner";
import * as catalog from "@/services/catalog";
import * as couponsService from "@/services/coupons";
import * as serviceRequestsService from "@/services/service-requests";
import { PermanentError } from "@/shared/errors";

async function ensureAdmin() {
  // Papel admin E autenticador: o mesmo critério do layout do painel.
  if (!isAdmin(await getCurrentUser())) throw new Error("Não autorizado.");
}

export type AdminFormState = { errors?: Record<string, string>; message?: string } | undefined;
export type SimpleResult = { ok: boolean; error?: string };

/**
 * Muda o status de um pedido à mão. A regra (status da saga, transição
 * válida, status que a tela mostrou) é do caso de uso; aqui só se valida a
 * entrada. `from` é o status que a tela mostrava quando a pessoa escolheu.
 */
export async function updateOrderStatus(orderId: string, status: string, from?: string): Promise<SimpleResult> {
  await ensureAdmin();
  if (!UUID.test(orderId)) return { ok: false, error: "Pedido não encontrado." };
  if (!isOrderStatus(status) || (from !== undefined && !isOrderStatus(from))) {
    return { ok: false, error: "Status inválido." };
  }

  const result = await changeOrderStatus({ orderId, to: status, ...(from ? { from } : {}) });
  if (!result.ok) return result;
  refresh();
  return { ok: true };
}

export async function toggleProductFlag(id: string, flag: "isActive" | "isFeatured"): Promise<SimpleResult> {
  await ensureAdmin();
  try {
    await catalog.setProductFlag(db, id, flag);
  } catch (error) {
    if (error instanceof PermanentError) return { ok: false, error: error.message };
    throw error;
  }
  refresh();
  return { ok: true };
}

export async function updateProduct(id: string, _prev: AdminFormState, formData: FormData): Promise<AdminFormState> {
  await ensureAdmin();
  const parsed = parseProductForm(formData);
  if (!parsed.ok) return { errors: parsed.errors };
  const { values } = parsed;

  try {
    await catalog.updateProduct(db, id, values);
  } catch (error) {
    if (error instanceof PermanentError) return { message: error.message };
    throw error;
  }
  redirect("/admin/produtos");
}

export async function createProduct(_prev: AdminFormState, formData: FormData): Promise<AdminFormState> {
  await ensureAdmin();
  const parsed = parseProductForm(formData);
  if (!parsed.ok) return { errors: parsed.errors };
  const { values } = parsed;

  let productId: string;
  try {
    ({ productId } = await catalog.createProduct(db, values));
  } catch (error) {
    if (error instanceof PermanentError) return { message: error.message };
    throw error;
  }
  // Direto para a edição: é lá que ficam as fotos (galeria com envio).
  redirect(`/admin/produtos/${productId}`);
}

// ---------------------------------------------------------------------------
// Variantes
// ---------------------------------------------------------------------------

export async function createVariant(
  productId: string,
  _prev: AdminFormState,
  formData: FormData,
): Promise<AdminFormState> {
  await ensureAdmin();
  const parsed = parseVariantForm(formData);
  if (!parsed.ok) return { errors: parsed.errors };
  const { values } = parsed;

  try {
    await catalog.createVariant(db, productId, values);
  } catch (error) {
    if (error instanceof PermanentError) return { message: error.message };
    throw error;
  }
  refresh();
  return { message: undefined };
}

export async function updateVariant(
  variantId: string,
  _prev: AdminFormState,
  formData: FormData,
): Promise<AdminFormState> {
  await ensureAdmin();
  const parsed = parseVariantForm(formData);
  if (!parsed.ok) return { errors: parsed.errors };
  const { values } = parsed;

  try {
    await catalog.updateVariant(db, variantId, values);
  } catch (error) {
    if (error instanceof PermanentError) return { message: error.message };
    throw error;
  }
  refresh();
  return { message: undefined };
}

export async function removeVariant(variantId: string): Promise<SimpleResult> {
  await ensureAdmin();
  const { deleted } = await catalog.deleteVariant(db, variantId);
  if (!deleted) return { ok: false, error: "Variante não encontrada." };
  refresh();
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Cupons
// ---------------------------------------------------------------------------

export async function createCoupon(_prev: AdminFormState, formData: FormData): Promise<AdminFormState> {
  await ensureAdmin();
  const parsed = parseCouponForm(formData);
  if (!parsed.ok) return { errors: parsed.errors };
  const { values } = parsed;

  try {
    await couponsService.createCoupon(db, values);
  } catch (error) {
    if (error instanceof PermanentError) return { message: error.message };
    throw error;
  }
  redirect("/admin/cupons");
}

export async function updateCoupon(
  couponId: string,
  _prev: AdminFormState,
  formData: FormData,
): Promise<AdminFormState> {
  await ensureAdmin();
  const parsed = parseCouponForm(formData);
  if (!parsed.ok) return { errors: parsed.errors };
  const { values } = parsed;

  try {
    await couponsService.updateCoupon(db, couponId, values);
  } catch (error) {
    if (error instanceof PermanentError) return { message: error.message };
    throw error;
  }
  redirect("/admin/cupons");
}

export async function toggleCouponActive(couponId: string): Promise<SimpleResult> {
  await ensureAdmin();
  try {
    await couponsService.setCouponActive(db, couponId);
  } catch (error) {
    if (error instanceof PermanentError) return { ok: false, error: error.message };
    throw error;
  }
  refresh();
  return { ok: true };
}

/**
 * Reprocessa da DLQ (painel de orquestração): uma mensagem (`messageId`) ou
 * tudo o que está parado naquela fila.
 */
export async function replayDeadLetter(queueName: string, messageId?: string): Promise<SimpleResult> {
  await ensureAdmin();
  if (!ALL_QUEUES.includes(queueName)) return { ok: false, error: "Fila desconhecida." };
  const replayed = await replayDeadLetters(queueName, messageId ? { messageId } : {});
  if (replayed === 0) return { ok: false, error: "Nada a reprocessar — a mensagem já saiu da DLQ." };
  refresh();
  return { ok: true };
}

/** Roda a reconciliação sob demanda (painel de orquestração). */
export async function runReconcile(): Promise<SimpleResult & { report?: Record<string, number> }> {
  await ensureAdmin();
  const { reconcile } = await import("@/saga/reconcile");
  const report = await reconcile();
  refresh();
  return { ok: true, report };
}

/**
 * Retoma uma saga parada depois do pagamento (`halted`), depois que alguém
 * corrigiu a causa. O avanço vai para a outbox; com o worker embutido, sai
 * daqui mesmo, depois da resposta.
 */
export async function resumeSaga(sagaId: string): Promise<SimpleResult> {
  await ensureAdmin();
  if (!UUID.test(sagaId)) return { ok: false, error: "Saga não encontrada." };
  const { resumed } = await resumeHaltedSaga(sagaId);
  if (!resumed) return { ok: false, error: "Essa saga não está parada." };
  runOperationsAfterResponse();
  refresh();
  return { ok: true };
}

/**
 * Desfaz de novo uma saga cuja compensação falhou (`failed`), depois que alguém
 * corrigiu a causa. As tentativas de desfazer recomeçam do zero; o avanço vai
 * para a outbox, como no Retomar.
 */
export async function retryCompensation(sagaId: string): Promise<SimpleResult> {
  await ensureAdmin();
  if (!UUID.test(sagaId)) return { ok: false, error: "Saga não encontrada." };
  const { resumed } = await retryFailedCompensation(sagaId);
  if (!resumed) return { ok: false, error: "Essa saga não está parada com algo a desfazer." };
  runOperationsAfterResponse();
  refresh();
  return { ok: true };
}

/**
 * Estorna o pedido de verdade: começa a saga de estorno (pagamentos devolve o
 * dinheiro, depois estoque, cupom, status e e-mail). Serve também para o
 * checkout parado depois da cobrança ("estornar e cancelar"). A regra (o que
 * dá para estornar, o que volta, clique duplo) é do caso de uso; aqui só se
 * valida a entrada.
 */
export async function refundOrder(orderNumber: string): Promise<SimpleResult> {
  await ensureAdmin();
  if (typeof orderNumber !== "string" || !ORDER_NUMBER.test(orderNumber)) {
    return { ok: false, error: "Pedido não encontrado." };
  }
  const result = await requestRefund(orderNumber);
  if (!result.ok) return { ok: false, error: result.error };
  refresh();
  return { ok: true };
}

/** Muda o andamento de um pedido de orçamento (painel /admin/orcamentos). */
export async function updateServiceRequestStatus(id: string, status: string): Promise<SimpleResult> {
  await ensureAdmin();
  try {
    await serviceRequestsService.updateServiceRequestStatus(db, id, status);
  } catch (error) {
    if (error instanceof PermanentError) return { ok: false, error: error.message };
    throw error;
  }
  refresh();
  return { ok: true };
}

// ---------------------------------------------------------------- galeria

export type ImageFormState = { ok?: boolean; message?: string; sentAt?: number } | undefined;

// Id que chega do navegador (argumento ligado com .bind) não é confiável: vira
// pedaço do nome do arquivo e vai para o banco como uuid.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// Número do pedido, idem: só o formato; se existe, o caso de uso confere.
const ORDER_NUMBER = /^[A-Za-z0-9-]{1,40}$/;

/**
 * Envia uma foto para a galeria. O produto é conferido ANTES de gravar o
 * arquivo; se o banco falhar depois, o arquivo é apagado (sem órfão no Blob).
 */
export async function uploadProductImage(
  productId: string,
  _prev: ImageFormState,
  formData: FormData,
): Promise<ImageFormState> {
  await ensureAdmin();
  const storage = mediaStorageFromEnv();
  if (!storage)
    return { message: "Armazenamento de imagens não configurado. Crie o Blob store na Vercel (docs/DEPLOY.md)." };
  if (!UUID.test(productId)) return { message: "Produto não encontrado." };
  const product = await db.query.products.findFirst({ where: eq(products.id, productId), columns: { id: true } });
  if (!product) return { message: "Produto não encontrado." };
  // Antes de gravar o arquivo, para não subir foto que vai ser recusada. Quem
  // garante o limite sem corrida é o serviço (trava a linha do produto).
  if ((await catalog.listProductImages(db, productId)).length >= catalog.MAX_PRODUCT_IMAGES) {
    return { message: `Limite de ${catalog.MAX_PRODUCT_IMAGES} fotos por produto. Remova uma antes de enviar outra.` };
  }

  const file = formData.get("image");
  if (!(file instanceof File)) return { message: "Escolha uma imagem." };
  const bytes = new Uint8Array(await file.arrayBuffer());
  const check = checkImageUpload({ size: file.size, bytes });
  if (!check.ok) return { message: check.error };

  const key = `produtos/${productId}/${randomUUID()}.${check.type === "jpeg" ? "jpg" : check.type}`;
  const url = await storage.put(key, Buffer.from(bytes), IMAGE_CONTENT_TYPES[check.type]);
  try {
    await catalog.addProductImage(db, productId, { url, altText: String(formData.get("altText") ?? "") });
  } catch (error) {
    await storage.remove(url);
    if (error instanceof PermanentError) return { message: error.message };
    throw error;
  }
  refresh();
  return { ok: true, sentAt: Date.now() };
}

export async function saveProductImageAlt(
  imageId: string,
  _prev: ImageFormState,
  formData: FormData,
): Promise<ImageFormState> {
  await ensureAdmin();
  if (!UUID.test(imageId)) return { message: "Imagem não encontrada." };
  const saved = await catalog.updateProductImageAlt(db, imageId, String(formData.get("altText") ?? ""));
  if (!saved) return { message: "Imagem não encontrada." };
  refresh();
  return { ok: true };
}

export async function reorderProductImage(imageId: string, move: string): Promise<SimpleResult> {
  await ensureAdmin();
  if (!UUID.test(imageId) || (move !== "first" && move !== "up" && move !== "down")) {
    return { ok: false, error: "Pedido inválido." };
  }
  if (!(await catalog.moveProductImage(db, imageId, move))) return { ok: false, error: "Imagem não encontrada." };
  refresh();
  return { ok: true };
}

/** Tira da galeria e apaga o arquivo (se for enviado pelo painel; foto do catálogo fica no repositório). */
export async function deleteProductImage(imageId: string): Promise<SimpleResult> {
  await ensureAdmin();
  if (!UUID.test(imageId)) return { ok: false, error: "Imagem não encontrada." };
  const removed = await catalog.removeProductImage(db, imageId);
  if (!removed) return { ok: false, error: "Imagem não encontrada." };
  // Falha ao apagar o arquivo não desfaz a remoção: a foto já saiu da loja.
  await mediaStorageFromEnv()
    ?.remove(removed.url)
    .catch(() => undefined);
  refresh();
  return { ok: true };
}
