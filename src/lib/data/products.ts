import { cache } from "react";
import { and, eq, gte, isNull, lt, lte, ne, or, type SQL, sql } from "drizzle-orm";
import { db } from "@/db";
import { categories, coupons, products, productSearchDocument } from "@/db/schema";
import type { Page } from "@/lib/domain/pagination";
import { toPrefixQuery } from "@/lib/search";

const activeProduct = eq(products.isActive, true);

export const getCategories = cache(async () => {
  return db.query.categories.findMany({
    orderBy: (c, { asc }) => [asc(c.name)],
  });
});

export const getCategoryBySlug = cache(async (slug: string) => {
  return db.query.categories.findFirst({
    where: eq(categories.slug, slug),
  });
});

export const getFeaturedProducts = cache(async (limit = 8) => {
  return db.query.products.findMany({
    where: and(eq(products.isFeatured, true), eq(products.isActive, true)),
    with: { category: true, images: { orderBy: (i, { asc }) => [asc(i.position)] } },
    orderBy: (p, { desc }) => [desc(p.createdAt)],
    limit,
  });
});

export const getProductsByCategorySlug = cache(async (slug: string, page: Page) => {
  const category = await getCategoryBySlug(slug);
  if (!category) return { category: null, products: [], total: 0 };

  const where = and(eq(products.categoryId, category.id), activeProduct);
  const [list, total] = await Promise.all([
    db.query.products.findMany({
      where,
      with: { images: { orderBy: (i, { asc }) => [asc(i.position)] } },
      orderBy: (p, { desc }) => [desc(p.createdAt), desc(p.id)],
      limit: page.limit,
      offset: page.offset,
    }),
    db.$count(products, where),
  ]);

  return { category, products: list, total };
});

/** Uma página do inventário ativo, mais o total (para paginação). */
export const listActiveProducts = cache(async (page: Page) => {
  const [items, total] = await Promise.all([
    db.query.products.findMany({
      where: activeProduct,
      with: { category: true, images: { orderBy: (i, { asc }) => [asc(i.position)] } },
      orderBy: (p, { desc }) => [desc(p.createdAt), desc(p.id)],
      limit: page.limit,
      offset: page.offset,
    }),
    db.$count(products, activeProduct),
  ]);
  return { items, total };
});

/** Só o que o sitemap precisa — não o catálogo inteiro com imagens. */
export const getProductSitemapEntries = cache(async () =>
  db.select({ slug: products.slug, updatedAt: products.updatedAt }).from(products).where(activeProduct),
);

/**
 * Busca full-text (índice GIN em `productSearchDocument`): cada palavra como
 * prefixo, sem acento, mais relevante primeiro — nome/marca/SKU acima de
 * descrição.
 */
export const searchProducts = cache(async (query: string, page: Page) => {
  const tsquery = toPrefixQuery(query);
  if (!tsquery) return { items: [], total: 0 };
  const match = sql`to_tsquery('portuguese'::regconfig, f_unaccent(${tsquery}))`;
  const document = productSearchDocument(products);
  const where = and(activeProduct, sql`${document} @@ ${match}`);
  const [items, total] = await Promise.all([
    db.query.products.findMany({
      where,
      with: { category: true, images: { orderBy: (i, { asc }) => [asc(i.position)] } },
      orderBy: (p, { desc }) => [desc(sql`ts_rank(${document}, ${match})`), desc(p.isFeatured), desc(p.id)],
      limit: page.limit,
      offset: page.offset,
    }),
    db.$count(products, where),
  ]);
  return { items, total };
});

/**
 * Busca do assistente: termo (mesmo full-text da vitrine), categoria e teto de
 * preço combinados, só produto ativo. Com estoque primeiro — é o que a pessoa
 * pode comprar agora.
 */
export async function findProductsForAssistant(filters: {
  term?: string | undefined;
  categorySlug?: string | undefined;
  maxPriceCents?: number | undefined;
  limit: number;
}) {
  const conditions = [activeProduct];
  // Sem termo não há relevância — e `ORDER BY 0` seria "coluna 0" no Postgres.
  let rank: SQL | null = null;
  if (filters.term) {
    const tsquery = toPrefixQuery(filters.term);
    if (!tsquery) return [];
    const match = sql`to_tsquery('portuguese'::regconfig, f_unaccent(${tsquery}))`;
    const document = productSearchDocument(products);
    conditions.push(sql`${document} @@ ${match}`);
    rank = sql`ts_rank(${document}, ${match})`;
  }
  if (filters.categorySlug) {
    const category = await getCategoryBySlug(filters.categorySlug);
    if (!category) return [];
    conditions.push(eq(products.categoryId, category.id));
  }
  if (filters.maxPriceCents !== undefined) conditions.push(lte(products.priceCents, filters.maxPriceCents));

  return db.query.products.findMany({
    where: and(...conditions),
    columns: { name: true, slug: true, brand: true, priceCents: true, stockQuantity: true },
    with: { category: { columns: { name: true } } },
    orderBy: (p, { desc }) => [
      desc(sql`${p.stockQuantity} > 0`),
      ...(rank ? [desc(rank)] : []),
      desc(p.isFeatured),
      desc(p.id),
    ],
    limit: filters.limit,
  });
}

/**
 * Cupom que vale AGORA — as mesmas condições de `evaluateCoupon`: ativo, já
 * começou, não venceu e não esgotou. Sem isso, "cupons em vigor" e a faixa do
 * topo anunciariam um código que o checkout recusa. Relógio do banco (ver
 * Pegadinhas em ARQUITETURA.md).
 */
const couponInForce = and(
  eq(coupons.isActive, true),
  lte(coupons.validFrom, sql`now()`),
  or(isNull(coupons.validUntil), gte(coupons.validUntil, sql`now()`)),
  or(isNull(coupons.maxUsage), lt(coupons.usageCount, coupons.maxUsage)),
);

const couponShowcase = {
  code: true,
  description: true,
  discountType: true,
  discountValue: true,
  minOrderCents: true,
} as const;

export const getActiveCoupons = cache(async () => {
  return db.query.coupons.findMany({
    where: couponInForce,
    columns: couponShowcase,
    orderBy: (c, { asc }) => [asc(c.minOrderCents)],
    limit: 6,
  });
});

/** Um cupom pelo código, só se estiver em vigor (a faixa do topo anuncia um específico). */
export const getCouponInForce = cache(async (code: string) => {
  const coupon = await db.query.coupons.findFirst({
    where: and(eq(coupons.code, code), couponInForce),
    columns: couponShowcase,
  });
  return coupon ?? null;
});

/** Produto à venda pelo slug. Desativado no painel = some da loja (a página dá 404). */
export const getProductBySlug = cache(async (slug: string) => {
  return db.query.products.findFirst({
    where: and(eq(products.slug, slug), activeProduct),
    with: {
      category: true,
      images: { orderBy: (i, { asc }) => [asc(i.position)] },
      variants: true,
      reviews: {
        with: { user: { columns: { name: true } } },
        orderBy: (r, { desc }) => [desc(r.createdAt)],
      },
    },
  });
});

export const getRelatedProducts = cache(async (categoryId: string, excludeProductId: string, limit = 4) => {
  return db.query.products.findMany({
    where: and(eq(products.categoryId, categoryId), eq(products.isActive, true), ne(products.id, excludeProductId)),
    with: { images: { orderBy: (i, { asc }) => [asc(i.position)] } },
    limit,
  });
});
