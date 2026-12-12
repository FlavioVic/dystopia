import { addFirstProductToCart, expect, logIn, signUp, test } from "./fixtures";

test.describe("acesso", () => {
  test("login do cliente do seed, senha errada e saída", async ({ page }) => {
    await logIn(page, "cliente@dystopia.dev", "senha-errada");
    await expect(page.getByText("E-mail ou senha inválidos.")).toBeVisible();

    await logIn(page, "cliente@dystopia.dev", "cliente123");
    await expect(page).toHaveURL(/\/conta/);
    await page.getByRole("button", { name: "Encerrar sessão" }).click();
    await expect(page).toHaveURL(/\/entrar/);
  });

  test("conta demo (senha pública): não é excluída, não avalia e avisa para não usar dado real", async ({ page }) => {
    await logIn(page, "cliente@dystopia.dev", "cliente123");
    await expect(page).toHaveURL(/\/conta/);
    await expect(
      page.getByText("A conta de demonstração é de todos os visitantes e não pode ser excluída."),
    ).toBeVisible();
    await expect(page.getByRole("button", { name: "Excluir minha conta" })).toHaveCount(0);

    await page.goto("/conta/enderecos");
    await expect(page.getByRole("note")).toContainText("conta pública de demonstração");

    await page.goto("/produtos");
    await page.locator('a[href^="/produto/"]').first().click();
    await page.waitForURL(/\/produto\//);
    await expect(page.getByText("A conta de demonstração não publica avaliações")).toBeVisible();
  });

  test("anônimo não entra na conta; cliente não entra no admin", async ({ page }) => {
    await page.goto("/conta");
    await expect(page).toHaveURL(/\/entrar/);
    // O painel também manda entrar levando a página pedida (busca inclusa).
    await page.goto("/admin/pedidos?pagina=2");
    await expect(page).toHaveURL(/\/entrar\?volta=%2Fadmin%2Fpedidos%3Fpagina%3D2$/);

    // Cliente logado: o admin manda para /entrar SEM volta, que manda quem já
    // tem sessão para /conta (com volta, voltaria ao admin: laço). O que
    // importa é não ficar no admin.
    await signUp(page);
    await page.goto("/admin");
    await expect(page).not.toHaveURL(/\/admin/);
    await expect(page.getByRole("heading", { name: "Comando" })).toHaveCount(0);
  });

  test("esqueci a senha: link no login, mesma resposta para qualquer e-mail, link inválido oferece outro", async ({
    page,
  }) => {
    await page.goto("/entrar");
    await page.getByRole("link", { name: "Esqueci minha senha" }).click();
    await expect(page).toHaveURL(/\/entrar\/esqueci/);

    // E-mail sem conta: a tela não pode dizer que ele não existe.
    await page.locator('input[name="email"]').fill(`ninguem-${Date.now()}@exemplo.dev`);
    await page.getByRole("button", { name: "Enviar link" }).click();
    await expect(page.getByRole("status")).toContainText("Se existir uma conta com esse e-mail");

    await page.goto("/entrar/redefinir?token=inventado");
    await expect(page.getByText("Este link não vale mais")).toBeVisible();
    await page.getByRole("link", { name: "Pedir outro link" }).click();
    await expect(page).toHaveURL(/\/entrar\/esqueci/);
  });

  test("título do login e do cadastro cabe numa linha (não quebra no meio da palavra)", async ({ page }) => {
    for (const width of [320, 375, 1280]) {
      await page.setViewportSize({ width, height: 800 });
      for (const path of ["/entrar", "/cadastro", "/entrar/esqueci"]) {
        await page.goto(path);
        // Mede com a Michroma carregada: com a fonte reserva a largura é outra.
        await page.evaluate(() => document.fonts.ready);
        const lines = await page
          .getByRole("heading", { level: 1 })
          .evaluate((el) =>
            Math.round(el.getBoundingClientRect().height / parseFloat(getComputedStyle(el).lineHeight)),
          );
        expect(lines, `${path} em ${width}px`).toBe(1);
      }
    }
  });

  test("sair derruba o login de verdade: o cookie copiado antes não vale mais", async ({ page, browser }) => {
    await signUp(page);
    const copied = await page.context().cookies();

    await page.getByRole("button", { name: "Encerrar sessão" }).click();
    await expect(page).toHaveURL(/\/entrar/);

    const elsewhere = await browser.newContext();
    await elsewhere.addCookies(copied);
    const stolen = await elsewhere.newPage();
    await stolen.goto("/conta");
    await expect(stolen).toHaveURL(/\/entrar/);
    await elsewhere.close();
  });

  test("sair dos outros aparelhos: o outro navegador cai, este continua", async ({ page, browser }) => {
    const customer = await signUp(page);
    const otherDevice = await browser.newContext();
    const phone = await otherDevice.newPage();
    await logIn(phone, customer.email, customer.password);
    await expect(phone).toHaveURL(/\/conta/);

    await page.goto("/conta/seguranca");
    await expect(page.getByText("2 sessões abertas, contando esta.")).toBeVisible();
    await page.getByRole("button", { name: "Sair dos outros aparelhos" }).click();
    await expect(page.getByText("1 sessão encerrada.")).toBeVisible();

    await phone.goto("/conta");
    await expect(phone).toHaveURL(/\/entrar/);
    await page.goto("/conta");
    await expect(page.getByRole("heading", { name: customer.name })).toBeVisible();
    await otherDevice.close();
  });

  test("cliente não vê o cadastro de autenticador (só o painel exige)", async ({ page }) => {
    await signUp(page);
    await page.goto("/conta/seguranca");
    await expect(page.getByRole("button", { name: "Sair dos outros aparelhos" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Configurar autenticador" })).toHaveCount(0);
  });

  test("cadastro com e-mail já usado avisa no campo", async ({ page }) => {
    await page.goto("/cadastro");
    await page.locator('input[name="name"]').fill("Outra Pessoa");
    await page.locator('input[name="email"]').fill("cliente@dystopia.dev");
    await page.locator('input[name="password"]').fill("senha-qualquer-1");
    await page.getByRole("button", { name: "Abrir ficha" }).click();
    await expect(page.getByText("Já existe uma conta com esse e-mail.")).toBeVisible();
  });
});

test.describe("carrinho", () => {
  test("aumentar, diminuir e remover item", async ({ page }) => {
    await addFirstProductToCart(page, "/produtos", { skipLowStock: true });
    await page.goto("/carrinho");

    await page.getByRole("button", { name: "Aumentar quantidade" }).first().click();
    await expect(page.getByRole("link", { name: /Carrinho \(2 itens\)/ })).toBeVisible();
    await page.getByRole("button", { name: "Diminuir quantidade" }).first().click();
    await expect(page.getByRole("link", { name: /Carrinho \(1 item\)/ })).toBeVisible();

    await page.getByRole("button", { name: "Remover" }).first().click();
    await expect(page.getByRole("heading", { name: "Nenhum item registrado." })).toBeVisible();
  });
});

test.describe("conta do cliente", () => {
  test("endereço salvo aparece na agenda", async ({ page }) => {
    await signUp(page);
    await page.goto("/conta/enderecos");
    // Recusa primeiro: o erro vai para o campo, o foco também, e o que foi digitado fica.
    await page.getByLabel("Apelido", { exact: true }).fill("Casa");
    await page.getByLabel("CEP", { exact: true }).fill("123");
    await page.getByRole("button", { name: "Salvar endereço" }).click();
    await expect(page.getByLabel("Destinatário", { exact: true })).toBeFocused();
    await expect(page.getByLabel("Destinatário", { exact: true })).toHaveAttribute("aria-invalid", "true");
    await expect(page.getByLabel("Apelido", { exact: true })).toHaveValue("Casa");

    await page.getByLabel("Destinatário", { exact: true }).fill("Cliente E2E");
    await page.getByLabel("CEP", { exact: true }).fill("01310100");
    await page.getByLabel("Rua", { exact: true }).fill("Avenida Paulista");
    await page.getByLabel("Número", { exact: true }).fill("1000");
    await page.getByLabel("Bairro", { exact: true }).fill("Bela Vista");
    await page.getByLabel("Cidade", { exact: true }).fill("São Paulo");
    await page.getByLabel("UF", { exact: true }).fill("SP");
    await page.getByRole("button", { name: "Salvar endereço" }).click();
    await expect(page.getByText(/Avenida Paulista, 1000/)).toBeVisible();
  });

  test("favoritar e avaliar um produto", async ({ page }) => {
    await signUp(page);
    const productPath = await addFirstProductToCart(page);
    await page.goto(productPath);

    // O nome sai do texto da tela (Salvar → Salvo); o estado também vai no aria-pressed.
    await page.getByRole("button", { name: "Salvar nos favoritos" }).first().click();
    await expect(page.getByRole("button", { name: "Salvo nos favoritos" }).first()).toHaveAttribute(
      "aria-pressed",
      "true",
    );

    // Título único: o produto do catálogo acumula avaliações de outras rodadas e
    // do outro tamanho de tela (rodam juntos).
    const title = `Cumpre o que promete ${Date.now().toString(36)}`;
    await page.getByRole("button", { name: "4 estrelas" }).click();
    // A nota escolhida fica à vista: estrelas em vermelho e "4 de 5" ao lado.
    await expect(page.getByText("4 de 5", { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "4 estrelas" })).toHaveClass(/text-primary/);
    await expect(page.getByRole("button", { name: "5 estrelas" })).not.toHaveClass(/text-primary/);
    // Título e comentário têm rótulo de verdade (não só placeholder).
    await page.getByLabel("Título (opcional)").fill(title);
    await page.getByLabel("Comentário (opcional)").fill("Montado e testado, sem surpresa.");
    await page.getByRole("button", { name: "Publicar avaliação" }).click();
    await expect(page.getByText(title)).toBeVisible();

    await page.goto("/favoritos");
    await expect(page.locator(`a[href="${productPath}"]`).first()).toBeVisible();
  });
});

test.describe("serviços", () => {
  test("pedido de orçamento devolve o protocolo", async ({ page }) => {
    await page.goto("/servicos");
    // O rádio é visualmente oculto: quem clica é o rótulo estilizado.
    await page.locator('label:has(input[name="kind"])').first().click();
    await page.locator('input[name="name"]').fill("Cliente E2E");
    await page.locator('input[name="email"]').fill("orcamento-e2e@exemplo.dev");
    await page.locator('textarea[name="details"]').fill("Computador desligando sozinho depois de meia hora de uso.");
    await page.getByRole("button", { name: "Registrar solicitação" }).click();
    await expect(page.getByText(/^DYS-S\d{6}$/)).toBeVisible();
  });

  test("orçamento recusado: o foco vai ao primeiro erro e o campo diz o porquê", async ({ page }) => {
    await page.goto("/servicos");
    const submit = page.getByRole("button", { name: "Registrar solicitação" });
    await submit.click();
    // Sem serviço: o rádio é oculto, então o foco cai no primeiro e o grupo lê o erro.
    await expect(page.locator('input[name="kind"]').first()).toBeFocused();
    await expect(page.getByRole("group", { name: "Serviço" })).toHaveAccessibleDescription("Selecione o serviço.");

    await page.locator('label:has(input[name="kind"])').first().click();
    await submit.click();
    const name = page.getByLabel("Nome", { exact: true });
    await expect(name).toBeFocused();
    await expect(name).toHaveAttribute("aria-invalid", "true");
    await expect(name).toHaveAccessibleDescription("Informe seu nome.");
  });
});
