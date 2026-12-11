import type { Page } from "@playwright/test";
import { addFirstProductToCart, expect, fillCheckoutAddress, signUp, test } from "./fixtures";

type Outcome = "approve" | "decline" | "flaky_once";

/** Conta nova → um produto no carrinho → checkout com o resultado do modo demonstração. */
async function buy(page: Page, outcome: Outcome, options: { coupon?: string } = {}) {
  await signUp(page);
  // Processadores do seed custam bem acima do mínimo do cupom (R$ 50).
  await addFirstProductToCart(page, options.coupon ? "/produtos?q=processador" : "/produtos");

  await page.goto("/carrinho");
  await page.locator('a[href="/checkout"]').click();
  await expect(page).toHaveURL(/\/checkout/);

  await fillCheckoutAddress(page);
  await page.locator('input[name="paymentMethod"][value="pix"]').check();
  if (options.coupon) {
    await page.getByRole("textbox", { name: "Código de diretiva" }).fill(options.coupon);
    await page.getByRole("button", { name: "Aplicar" }).click();
    await expect(page.getByText("Desconto", { exact: true })).toBeVisible();
  }
  await page.locator(`input[name="simulate"][value="${outcome}"]`).check();
  await page.getByRole("button", { name: "Confirmar aquisição" }).click();

  await expect(page).toHaveURL(/\/pedido\/DYS-/);
}

test.describe("checkout", () => {
  test("compra aprovada: a saga conclui e a página do pedido confirma", async ({ page }) => {
    await buy(page, "approve");
    // O pagamento é remoto (outro processo): a página começa "processando" e
    // se atualiza sozinha até a saga terminar.
    await expect(page.getByRole("heading", { name: "Aquisição registrada." })).toBeVisible({ timeout: 30_000 });
    await expect(page.getByText("Pago", { exact: true })).toBeVisible();
    // O desfecho troca a frase da região viva (anunciada ao leitor de tela), e o
    // aviso de "atualiza sozinha" sai junto com o relógio.
    await expect(page.getByRole("status").filter({ hasText: "O pagamento foi aprovado" })).toBeVisible();
    await expect(page.getByText("Esta página se atualiza sozinha.")).toHaveCount(0);
    // O andamento são os eventos do pedido, na língua do cliente — não os passos da saga.
    await expect(page.getByText("Pedido recebido")).toBeVisible();
    await expect(page.getByText("Pagamento aprovado")).toBeVisible();
    await expect(page.getByText("Reserva de estoque")).toHaveCount(0);
  });

  test("pagamento recusado: a saga desfaz tudo e o pedido aparece cancelado", async ({ page }) => {
    await buy(page, "decline");
    await expect(page.getByRole("heading", { name: "Aquisição não concluída." })).toBeVisible({ timeout: 30_000 });
    await expect(page.getByText(/foi desfeito/)).toBeVisible();
    // O motivo vem do evento de cancelamento.
    await expect(page.getByText(/recusado pela operadora/).first()).toBeVisible();
  });

  test("gateway instável: o retry passa pela fila e o pedido conclui", async ({ page }) => {
    await buy(page, "flaky_once");
    // A 1ª cobrança falha e volta pela fila de espera; o cliente só vê o
    // pedido pago (as tentativas ficam no painel de operação).
    await expect(page.getByRole("heading", { name: "Aquisição registrada." })).toBeVisible({ timeout: 45_000 });
    await expect(page.getByText("Pagamento aprovado")).toBeVisible();
  });

  test("cupom aplicado no checkout entra no pedido", async ({ page }) => {
    await buy(page, "approve", { coupon: "BEMVINDO10" });
    await expect(page.getByRole("heading", { name: "Aquisição registrada." })).toBeVisible({ timeout: 30_000 });
    await expect(page.getByText(/desconto/i).first()).toBeVisible();
  });

  test("pedido de uma pessoa não abre para outra", async ({ page, browser }) => {
    await buy(page, "approve");
    const orderUrl = page.url();

    const other = await browser.newContext();
    const otherPage = await other.newPage();
    await signUp(otherPage);
    const response = await otherPage.goto(orderUrl);
    expect(response?.status()).toBe(404);
    await expect(otherPage.getByRole("heading", { name: "Registro inexistente" })).toBeVisible();
    await other.close();
  });
});

test.describe("login que volta para a origem", () => {
  test("visitante: carrinho → finalizar → entrar → volta ao checkout com o item", async ({ page, browser }) => {
    // A conta nasce noutro navegador: aqui a pessoa é visitante até entrar.
    const elsewhere = await browser.newContext();
    const customer = await signUp(await elsewhere.newPage());
    await elsewhere.close();

    await addFirstProductToCart(page);
    await page.goto("/carrinho");
    await page.getByRole("link", { name: "Prosseguir para aquisição" }).click();
    await expect(page).toHaveURL(/\/entrar\?volta=%2Fcheckout$/);
    // Quem ainda não tem conta leva o destino para o cadastro também.
    await expect(page.getByRole("link", { name: "Abrir registro" })).toHaveAttribute(
      "href",
      "/cadastro?volta=%2Fcheckout",
    );

    await page.getByLabel("E-mail", { exact: true }).fill(customer.email);
    await page.getByLabel("Senha", { exact: true }).fill(customer.password);
    await page.getByRole("button", { name: "Identificar-se" }).click();

    // De volta ao checkout, com o carrinho de visitante já na conta.
    await expect(page).toHaveURL(/\/checkout$/);
    await expect(page.getByRole("heading", { level: 1, name: "Aquisição" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Confirmar aquisição" })).toBeVisible();
  });

  test("destino fora do site é ignorado: quem já entrou vai para a conta", async ({ page }) => {
    await signUp(page);
    for (const volta of ["//golpe.example", "https://golpe.example/checkout", "/\\golpe.example"]) {
      await page.goto(`/entrar?volta=${encodeURIComponent(volta)}`);
      await expect(page, volta).toHaveURL(/\/conta$/);
    }
  });
});

test.describe("rota do cron", () => {
  test("sem o segredo, ou com o errado, recusa", async ({ request }) => {
    expect((await request.get("/api/cron/fila")).status()).toBe(401);
    expect((await request.get("/api/cron/fila", { headers: { authorization: "Bearer chute" } })).status()).toBe(401);
  });
});
