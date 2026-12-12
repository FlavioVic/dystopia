import type { Page } from "@playwright/test";
import { ADMIN_STATE } from "./admin-auth";
import { addFirstProductToCart, blockingViolations, expect, fillCheckoutAddress, signUp, test } from "./fixtures";

/**
 * Acessibilidade automática (axe, regras WCAG 2.1 A/AA) nas páginas públicas,
 * da conta e do admin — e no que só existe depois de um clique: menus abertos,
 * galeria em tela cheia, erros de formulário, avaliação e a página do pedido.
 * O helper (`blockingViolations`, em fixtures.ts) falha em violação "serious"
 * ou "critical".
 *
 * Com movimento reduzido: o axe mede contraste no instante da análise, e no
 * meio do fade de entrada o elemento ainda está semitransparente.
 */
test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
});
const PAGES = [
  "/",
  "/produtos",
  "/produtos?q=memoria",
  "/servicos",
  "/portfolio",
  "/sobre",
  "/privacidade",
  "/entrar",
  "/entrar/esqueci",
  "/entrar/redefinir?token=inventado",
  "/cadastro",
  "/carrinho",
  "/nao-existe",
];

for (const path of PAGES) {
  test(`acessibilidade: ${path}`, async ({ page }) => {
    await page.goto(path);
    expect(await blockingViolations(page), `violações em ${path}`).toEqual([]);
  });
}

test("faixa da home: sem botão de pausar, ela mesma para com o foco (WCAG 2.2.2)", async ({ page }) => {
  // Aqui o movimento importa: a faixa só anda sem o pedido de movimento reduzido.
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.goto("/");
  const strip = page.getByRole("region", { name: "Serviços e ferramentas" });
  const playState = () =>
    strip.locator(".marquee-track").evaluate((track) => getComputedStyle(track).animationPlayState);

  await expect.poll(playState).toBe("running");
  await expect(strip.getByRole("button")).toHaveCount(0);
  // O Tab chega nela (e o toque dá o foco no celular): parada enquanto o foco fica.
  await strip.focus();
  await expect.poll(playState).toBe("paused");
});

/** Abre um produto da listagem pelo link do nome (a foto fica fora da árvore de acessibilidade). */
async function openSomeProduct(page: Page) {
  await page.goto("/produtos");
  await page.getByRole("article").first().getByRole("link").first().click();
  await expect(page).toHaveURL(/\/produto\//);
}

test("acessibilidade: página de produto e galeria em tela cheia", async ({ page }) => {
  await openSomeProduct(page);
  const found = await blockingViolations(page);

  await page.getByRole("button", { name: /Ampliar imagem/ }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  found.push(...(await blockingViolations(page)));
  expect(found).toEqual([]);
});

test("acessibilidade: menus do cabeçalho abertos", async ({ page }) => {
  await page.goto("/");
  // Desktop tem o menu "Loja"; o celular, o "Menu" que cobre a página.
  const store = page.getByRole("button", { name: "Loja" });
  const opener = (await store.isVisible()) ? store : page.getByRole("button", { name: "Menu" });
  await opener.click();
  await expect(opener).toHaveAttribute("aria-expanded", "true");
  await expect(page.locator("#menu-loja, #menu-celular").getByRole("link").first()).toBeVisible();
  expect(await blockingViolations(page)).toEqual([]);
});

test("acessibilidade: área do cliente e checkout, inclusive com erro", async ({ page }) => {
  await signUp(page);
  await addFirstProductToCart(page);
  const found: string[] = [];
  for (const path of ["/conta", "/conta/enderecos", "/conta/seguranca", "/favoritos", "/carrinho", "/checkout"]) {
    await page.goto(path);
    found.push(...(await blockingViolations(page)));
  }
  // Endereço em branco: os erros ligados aos campos também passam pelo axe.
  await page.getByRole("button", { name: "Confirmar aquisição" }).click();
  await expect(page.getByText("Informe a rua.")).toBeVisible();
  found.push(...(await blockingViolations(page)));
  expect(found).toEqual([]);
});

test("acessibilidade: página do pedido e formulário de avaliação", async ({ page }) => {
  await signUp(page);
  const productPath = await addFirstProductToCart(page);
  await page.goto("/checkout");
  await fillCheckoutAddress(page);
  await page.getByRole("radio", { name: /Pix/ }).check();
  await page.getByRole("button", { name: "Confirmar aquisição" }).click();
  await expect(page).toHaveURL(/\/pedido\/DYS-/);
  const found = await blockingViolations(page);
  // Depois do desfecho (a região viva troca de frase), de novo.
  await expect(page.getByRole("heading", { level: 1, name: /Aquisição (registrada|não concluída)\./ })).toBeVisible({
    timeout: 30_000,
  });
  found.push(...(await blockingViolations(page)));

  await page.goto(productPath);
  await expect(page.getByLabel("Título (opcional)")).toBeVisible();
  found.push(...(await blockingViolations(page)));
  // Sem nota: o erro fica ligado às estrelas e o foco vai para a primeira.
  await page.getByRole("button", { name: "Publicar avaliação" }).click();
  await expect(page.getByText("Escolha de 1 a 5 estrelas.")).toBeVisible();
  await expect(page.getByRole("button", { name: "1 estrela", exact: true })).toBeFocused();
  found.push(...(await blockingViolations(page)));
  expect(found).toEqual([]);
});

test.describe(() => {
  test.use({ storageState: ADMIN_STATE });
  test("acessibilidade: painel admin", async ({ page }) => {
    const found: string[] = [];
    for (const path of [
      "/conta/seguranca",
      "/admin",
      "/admin/pedidos",
      "/admin/produtos",
      "/admin/produtos/novo",
      "/admin/cupons",
      "/admin/orcamentos",
      "/admin/orquestracao",
    ]) {
      await page.goto(path);
      found.push(...(await blockingViolations(page)));
    }
    expect(found).toEqual([]);
  });
});
