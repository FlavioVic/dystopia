import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";

/**
 * Smoke de SEO/GEO contra a loja rodando: os arquivos que robô e assistente de
 * IA leem respondem, e as páginas que importam declaram canonical e JSON-LD
 * válido (um JSON quebrado é ignorado inteiro pelo buscador, sem aviso).
 */

test("sitemap.xml, robots.txt e llms.txt respondem com o conteúdo certo", async ({ request }) => {
  const sitemap = await request.get("/sitemap.xml");
  expect(sitemap.status()).toBe(200);
  expect(await sitemap.text()).toMatch(/<urlset[\s\S]*<loc>[^<]*\/produto\//);

  const robots = await request.get("/robots.txt");
  expect(robots.status()).toBe(200);
  const rules = await robots.text();
  expect(rules).toMatch(/Sitemap: \S+\/sitemap\.xml/);
  expect(rules).toMatch(/Disallow: \/checkout/);

  const llms = await request.get("/llms.txt");
  expect(llms.status()).toBe(200);
  expect(llms.headers()["content-type"]).toContain("text/");
  expect(await llms.text()).toMatch(/^# /m);
});

/** Canonical da página e os tipos de todos os blocos JSON-LD (que precisam ser JSON válido). */
async function seoOf(page: Page) {
  const canonical = await page.locator('link[rel="canonical"]').getAttribute("href");
  const types: string[] = [];
  const collect = (node: unknown): void => {
    if (Array.isArray(node)) return node.forEach(collect);
    if (!node || typeof node !== "object") return;
    const type = (node as Record<string, unknown>)["@type"];
    if (typeof type === "string") types.push(type);
    Object.values(node).forEach(collect);
  };
  const blocks = await page.locator('script[type="application/ld+json"]').allTextContents();
  for (const block of blocks) collect(JSON.parse(block));
  return { canonical: canonical ? new URL(canonical).pathname : null, blocks: blocks.length, types };
}

test("home e produto: canonical presente e JSON-LD parseável", async ({ page }) => {
  await page.goto("/");
  const home = await seoOf(page);
  expect(home.canonical).toBe("/");
  expect(home.blocks).toBeGreaterThan(0);

  await page.goto("/produtos");
  await page.getByRole("article").first().getByRole("link").first().click();
  await expect(page).toHaveURL(/\/produto\//);
  const product = await seoOf(page);
  expect(product.canonical).toBe(new URL(page.url()).pathname);
  expect(product.types).toContain("Product");
});
