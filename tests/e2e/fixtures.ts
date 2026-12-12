import AxeBuilder from "@axe-core/playwright";
import { expect, test as base, type Page } from "@playwright/test";

/**
 * Todo teste falha se o navegador registrar erro: exceção de JavaScript,
 * `console.error` ou violação da CSP. É o que garante que a CSP não quebrou
 * nada que a pessoa não veria no teste.
 *
 * O Chrome põe no console a violação de um recurso barrado (script, frame,
 * fetch), mas não a de um `eval` cujo erro o próprio código engoliu (era o
 * zod testando `new Function` em toda página com formulário). Por isso a
 * página também escuta o `securitypolicyviolation` e o repassa ao console. Só
 * no documento da loja: os iframes do Stripe têm a CSP deles.
 */
export const test = base.extend<{ browserErrors: string[] }>({
  browserErrors: [
    async ({ page }, use) => {
      const errors: string[] = [];
      await page.addInitScript(() => {
        if (window.top !== window) return;
        document.addEventListener("securitypolicyviolation", (event) => {
          console.error(
            `CSP: ${event.effectiveDirective} barrou ${event.blockedURI || "(inline)"} em ${event.sourceFile || location.pathname}`,
          );
        });
      });
      page.on("pageerror", (error) => errors.push(`exceção: ${error.message}`));
      page.on("console", (message) => {
        // 404 de recurso é o próprio teste de 404 pedindo — não é erro de página.
        if (message.type() !== "error" || /status of 404/.test(message.text())) return;
        if (isBlockedStripeTelemetry(message.text(), message.location().url)) return;
        errors.push(message.text());
      });
      await use(errors);
      expect(errors, "erros no navegador").toEqual([]);
    },
    { auto: true },
  ],
});

export { expect };

/**
 * Domínio do Stripe que a REDE de quem roda o teste não alcança (o antifraude
 * dele, `m.stripe.com`, cai em lista de bloqueio de DNS e de adblock). Não é
 * erro da página nem da CSP — violação de CSP tem outra mensagem e continua
 * derrubando o teste.
 */
function isBlockedStripeTelemetry(text: string, url: string): boolean {
  if (!/net::ERR_(NAME_NOT_RESOLVED|BLOCKED_BY_CLIENT|CONNECTION_REFUSED)/.test(text)) return false;
  try {
    return /(^|\.)stripe\.(com|network)$/.test(new URL(url).hostname);
  } catch {
    return false;
  }
}

/**
 * Acessibilidade automática (axe, regras WCAG 2.1 A/AA) do que está na tela
 * AGORA — por isso serve para menu aberto, painel e tela cheia. Devolve só as
 * violações "serious" e "critical" (as que impedem alguém de usar a página com
 * leitor de tela, teclado ou baixa visão), já em texto para o `expect`.
 * `include` restringe a um pedaço (ex.: o painel do assistente).
 *
 * Rode com movimento reduzido (`page.emulateMedia({ reducedMotion: "reduce" })`):
 * o axe mede contraste no instante da análise, e no meio de um fade de entrada
 * o elemento ainda está semitransparente.
 */
export async function blockingViolations(page: Page, options: { include?: string } = {}): Promise<string[]> {
  let builder = new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]);
  if (options.include) builder = builder.include(options.include);
  const { violations } = await builder.analyze();
  return violations
    .filter((v) => v.impact === "serious" || v.impact === "critical")
    .map(
      (v) =>
        `${new URL(page.url()).pathname} ${v.id} (${v.impact}): ${v.nodes.length}× — ${v.nodes[0]?.target.join(" ")}`,
    );
}

/** Conta nova e única por teste (os testes rodam em paralelo). */
export function newCustomer() {
  const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  return { name: "Cliente E2E", email: `e2e-${id}@exemplo.dev`, password: "senha-e2e-segura" };
}

/** Cadastro de uma conta nova pela tela (termina logado, em /conta). */
export async function signUp(page: Page) {
  const customer = newCustomer();
  await page.goto("/cadastro");
  await page.getByLabel("Nome", { exact: true }).fill(customer.name);
  await page.getByLabel("E-mail", { exact: true }).fill(customer.email);
  await page.getByLabel("Senha", { exact: true }).fill(customer.password);
  await page.getByRole("button", { name: "Abrir ficha" }).click();
  await expect(page).toHaveURL(/\/conta/);
  return customer;
}

/** Endereço novo no checkout (conta recém-criada não tem endereço salvo). */
export async function fillCheckoutAddress(page: Page) {
  await page.getByLabel("CEP", { exact: true }).fill("60000000");
  await page.getByLabel("Rua", { exact: true }).fill("Rua do Teste");
  await page.getByLabel("Número", { exact: true }).fill("42");
  await page.getByLabel("Bairro", { exact: true }).fill("Centro");
  await page.getByLabel("Cidade", { exact: true }).fill("Fortaleza");
  await page.getByLabel("UF", { exact: true }).fill("CE");
}

/** Login pela tela. Padrão: o admin do seed (senha por E2E_ADMIN_PASSWORD). */
export async function logIn(
  page: Page,
  email = "admin@dystopia.dev",
  password = process.env.E2E_ADMIN_PASSWORD ?? "admin123",
) {
  await page.goto("/entrar");
  await page.getByLabel("E-mail", { exact: true }).fill(email);
  await page.getByLabel("Senha", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Identificar-se" }).click();
}

/**
 * Um produto com estoque de uma listagem no carrinho; devolve o caminho dele.
 * Os testes rodam em paralelo e compram de verdade: o produto é sorteado entre
 * os da página, e se um esgotar no meio (a loja responde "esgotado",
 * corretamente), tenta o próximo. Quem depende de preço (cupom com mínimo) passa uma busca.
 *
 * A listagem mostra os mais novos primeiro, e numa stack reaproveitada a 1ª
 * página pode ser só de produtos criados por outros testes: aí segue para a
 * próxima página.
 */
export async function addFirstProductToCart(
  page: Page,
  listing = "/produtos",
  // Quem vai aumentar a quantidade pula produto com o selo "Últimas NN" (≤ 3 em
  // estoque): numa stack reaproveitada, o mais barato pode ter sobrado com 1.
  options: { skipLowStock?: boolean } = {},
): Promise<string> {
  await page.goto(listing);
  for (let pageNumber = 1; pageNumber <= 10; pageNumber += 1) {
    const added = await addFromCurrentPage(page, options.skipLowStock ?? false);
    if (added) return added;
    const next = page.locator('nav[aria-label="Paginação"] a[rel="next"]');
    if ((await next.count()) === 0) break;
    await page.goto((await next.getAttribute("href"))!);
  }
  throw new Error(`nenhum produto com estoque em ${listing}`);
}

async function addFromCurrentPage(page: Page, skipLowStock: boolean): Promise<string | null> {
  const buttons = page.getByRole("button", { name: "Adicionar ao carrinho" });
  const total = await buttons.count();
  const plenty: string[] = [];
  const low: string[] = [];
  for (let i = 0; i < total; i += 1) {
    const article = buttons.nth(i).locator("xpath=ancestor::article[1]");
    const href = await article.locator('a[href^="/produto/"]').first().getAttribute("href");
    // Produto criado por outro teste (slug com `-e2e-`) tem estoque pequeno e
    // vida curta: comprar dele faz um teste esgotar o produto do outro no meio
    // do checkout.
    if (!href || href.includes("-e2e-")) continue;
    const isLow = (await article.getByText(/^Últimas \d+$/).count()) > 0;
    if (isLow && skipLowStock) continue;
    (isLow ? low : plenty).push(href);
  }
  // Sorteado, não "o primeiro": uma dúzia de compras em paralelo no mesmo
  // produto esgota o estoque dele no meio do checkout (pedido desfeito, teste
  // vermelho). Os com estoque folgado vêm antes dos "Últimas NN".
  const hrefs = [...shuffle(plenty), ...shuffle(low)];
  // O card fica preso ao link (estável): o botão muda de nome depois do clique,
  // e um localizador por "i-ésimo botão Adicionar" passaria a apontar para o próximo.
  for (const href of hrefs) {
    const card = page
      .locator("article")
      .filter({ has: page.locator(`a[href="${href}"]`) })
      .first();
    await card.getByRole("button", { name: "Adicionar ao carrinho" }).click();
    const added = card.getByRole("button", { name: "Registrado no carrinho" });
    if (
      await added.waitFor({ timeout: 5_000 }).then(
        () => true,
        () => false,
      )
    )
      return href;
  }
  return null;
}

function shuffle<T>(items: T[]): T[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}
