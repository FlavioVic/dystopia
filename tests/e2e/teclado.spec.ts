import { expect, test } from "./fixtures";

/**
 * Navegação só por teclado: o caminho de quem não usa mouse. Pular o
 * cabeçalho, abrir e fechar os menus sem perder o foco, uma parada de Tab por
 * produto e a página atual dita ao leitor de tela.
 */

test("skip link: o primeiro Tab mostra 'Pular para o conteúdo' e o Enter leva ao conteúdo", async ({ page }) => {
  await page.goto("/sobre");
  await page.keyboard.press("Tab");
  const skip = page.getByRole("link", { name: "Pular para o conteúdo" });
  await expect(skip).toBeFocused();
  await expect(skip).toBeVisible();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("main")).toBeFocused();
});

test("menu Loja: Esc fecha e devolve o foco ao botão", async ({ page }) => {
  await page.goto("/");
  const store = page.getByRole("button", { name: "Loja" });
  test.skip(!(await store.isVisible()), "menu Loja é do desktop; o celular tem o próprio teste");

  await store.focus();
  await page.keyboard.press("Enter");
  await expect(store).toHaveAttribute("aria-expanded", "true");
  const firstCategory = page.locator("#menu-loja").getByRole("link").first();
  await firstCategory.focus();
  await expect(firstCategory).toBeFocused();

  // O Esc desmonta os links: o foco não pode cair no <body>.
  await page.keyboard.press("Escape");
  await expect(store).toHaveAttribute("aria-expanded", "false");
  await expect(store).toBeFocused();
});

test("menu do celular: Tab fica dentro do menu aberto e Esc fecha devolvendo o foco", async ({ page }) => {
  await page.goto("/");
  const toggle = page.getByRole("button", { name: "Menu" });
  test.skip(!(await toggle.isVisible()), "menu do celular só aparece em tela estreita");

  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  // Muitos Tabs (mais que os itens do menu): o foco dá a volta, nunca sai para a página atrás.
  for (let i = 0; i < 30; i += 1) {
    await page.keyboard.press("Tab");
    const inside = await page.evaluate(() => {
      const active = document.activeElement;
      return Boolean(active?.closest("#menu-celular") || active?.getAttribute("aria-controls") === "menu-celular");
    });
    expect(inside, `Tab nº ${i + 1} saiu do menu`).toBe(true);
  }

  await page.keyboard.press("Escape");
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(toggle).toBeFocused();
});

test("listagem: uma parada de Tab por produto, e o link da barra diz qual é a página atual", async ({ page }) => {
  await page.goto("/produtos");
  const cards = page.getByRole("article");
  const total = await cards.count();
  expect(total).toBeGreaterThan(0);
  // A foto e o nome levam ao mesmo produto; só o nome entra na ordem de Tab.
  const tabbable = page.locator('article a[href^="/produto/"]:not([tabindex="-1"])');
  await expect(tabbable).toHaveCount(total);

  await page.goto("/servicos");
  const nav = page.getByRole("navigation", { name: /^Principal/ }).filter({ visible: true });
  if ((await nav.count()) === 0) await page.getByRole("button", { name: "Menu" }).click();
  await expect(
    page
      .getByRole("navigation", { name: /^Principal/ })
      .filter({ visible: true })
      .getByRole("link", { name: "Serviços", exact: true }),
  ).toHaveAttribute("aria-current", "page");
});
