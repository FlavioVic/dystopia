# Testes

O que é testado, como rodar e onde cada teste mora. O porquê das escolhas está
em [`DECISOES.md`](DECISOES.md#15-testes-contra-infraestrutura-real).

## O que é testado

Três tipos de teste. Só os de integração e os de navegador usam infraestrutura
de verdade; os unitários testam função pura, sem banco nem fila. A lista:
unitários, integração contra Postgres e RabbitMQ reais (broker fora,
reconexão, consumidor que morre sem `ack`, estoque e carrinho sob
concorrência, migrations com dados antigos) e navegador com Playwright em
desktop e celular: compras (aprovada, recusada, instável, fora do ar com
compensação da saga, com cupom, e pelo Stripe em modo de teste, quando há
chave), bordas do checkout (carrinho vazio, endereço inválido, cupom
inexistente), conta, carrinho, orçamento, admin, isolamento entre clientes,
exportação de dados (LGPD) e acessibilidade (axe, WCAG 2.1 AA).

Testes de arquitetura (unitários) impedem serviço de importar serviço, Server
Action de escrever no banco ou abrir transação, a borda de conhecer a fila e
action do admin sem checagem de papel.

## Como rodar

```bash
npm test             # unitários + integração (Postgres e RabbitMQ reais)
npm run test:unit    # só o que não precisa de banco
npm run test:e2e     # navegador, contra a loja rodando (ver playwright.config.ts)
```

O runner cria e migra um banco próprio (`dystopia_test`) e isola as filas num
prefixo próprio, com filas de espera de milissegundos — o retry passa de
verdade pelo broker. Os testes verificam efeito, não chamada: depois de um
pagamento recusado, a asserção é "o estoque voltou, nada foi cobrado, o
pedido está cancelado". Um teste de caos sobe o worker como processo, mata com
SIGKILL no meio de um avanço e publica avanços em dobro; outro derruba a rede
dele até o banco e o broker (corte e partição maior que o lease). Nos dois,
toda saga termina e cada efeito acontece uma vez só.

Os testes de navegador cobrem também as bordas do storefront público: a
compensação da saga quando o gateway fica fora do ar (`unavailable` — a fila
esgota as tentativas, o estoque é devolvido e nada é cobrado), o checkout de
carrinho vazio, o endereço em branco e o cupom inexistente; a trilha
produto → categoria com varredura do axe; e o download dos próprios dados
(`GET /conta/dados`, LGPD) — JSON anexo, sem o hash da senha, e 401 para quem
não está logado. Mirados em papel/rótulo acessível, para sobreviverem ao
redesenho visual.

O CI (`.github/workflows/ci.yml`) roda tipos, lint, formatação, migrations em
banco limpo (Postgres 18, como a produção), testes e build, e depois os testes
de navegador contra a stack do compose e o Lighthouse nas páginas públicas
(acessibilidade, boas práticas e SEO barram o PR; performance avisa).

## Onde cada teste mora

- `tests/unit/` — função pura, sem banco (`npm run test:unit`).
- `tests/integration/` — Postgres e RabbitMQ reais, rodando em série;
  `resetDatabase()` no `beforeEach` (trunca e esvazia as filas de teste) e
  `closeDatabase()` no `after` (fecha pool e conexão AMQP — senão o processo
  não encerra). Retry passa de verdade pelas filas de espera (50–400 ms nos
  testes): espere com `waitForRetries()`, não adiante relógio.
- `tests/e2e/` — navegador (Playwright, `npm run test:e2e`) contra a loja
  rodando — por padrão a stack do `docker compose --profile app`. A fixture
  falha o teste em qualquer erro de console ou violação de CSP; o
  `acessibilidade.spec.ts` roda o axe (WCAG 2.1 AA) nas páginas públicas,
  da conta e do admin. Os testes compram de verdade e rodam em paralelo:
  não dependa do "primeiro produto da lista" nem de estoque fixo.
  `stripe.spec.ts` paga pelo Stripe real (modo de teste: `4242…` aprova,
  `4000 0000 0000 0002` recusa) e se pula quando o app não tem chave — na
  stack, `STRIPE_PUBLISHABLE_KEY`/`STRIPE_SECRET_KEY` de teste no `.env`; no
  CI, secrets do repositório. A fixture ignora só falha de REDE para domínio
  do Stripe (antifraude bloqueado por DNS/adblock), nunca violação de CSP.
- `tests/integration/chaos-worker.test.ts` — caos: sobe o worker de verdade
  (o processo do `npm run worker`), mata com SIGKILL no meio de um avanço,
  publica avanços em dobro e deixa dois workers disputando as filas; no fim,
  cada efeito (estoque, cupom, cobrança, e-mail, carrinho) aconteceu uma vez
  e nada sobrou em fila. Leva ~35 s, porque espera o lease do morto vencer
  (30 s, o de produção).
- `tests/integration/chaos-network.test.ts` — caos de rede: o worker de
  verdade fica de pé, e o que cai é a rede até o Postgres e o RabbitMQ, por
  um proxy TCP dentro do teste (`helpers/flaky-proxy.ts`, sem toxiproxy nem
  container a mais). No corte (conexões com RST, novas recusadas por um
  tempo), o worker tem que ficar de pé e reconectar. Na partição (a rede para
  sem fechar nada, por mais que o lease), outro worker assume, e as gravações
  atrasadas do isolado não podem aplicar nada. ~70 s, as duas esperas do
  lease. Foi este teste que achou a conexão emprestada sem ouvinte de `error`
  (`db/index.ts`).
- `tests/integration/saga-lease.test.ts` — o outro lado do lease: o executor
  que NÃO morreu, só sumiu além do prazo e voltou (o zumbi). Ele fica preso
  num lock de linha no meio da baixa de estoque, outro assume e ele volta.
  O fencing (`holdLease` e as gravações filtradas por `locked_by`) barra o que
  ele ia gravar, e o estoque baixa uma vez só.
- `tests/integration/migrations.test.ts` — migration que transforma DADO
  ganha teste: banco descartável, aplica até a anterior, insere dados no
  formato antigo, aplica e confere.
- `tests/helpers/` — fixtures (`seedCheckoutFixture`), o atalho `startCheckout`,
  que monta o pedido igual à Server Action, e `work()`/`settleSaga()`/
  `pendingWork()` para consumir e inspecionar as filas.
- O runner (`tests/run.ts`) deriva o banco de teste do `DATABASE_URL`
  (`..._test`), cria e migra sozinho.
- Teste de comportamento, não de implementação: os casos de saga checam o
  **efeito** (estoque, cobrança, status, carrinho), não a chamada interna.
- CI (`.github/workflows/ci.yml`) repete a sequência completa com Postgres e
  RabbitMQ de verdade: tipos → lint → migrations em banco limpo → testes →
  build. Se passar local e quebrar no CI, suspeite de algo que depende do
  banco de dev já populado.
- Lighthouse (`lighthouserc.json`) roda no fim do job de navegador, contra a
  mesma stack, em cinco páginas públicas: acessibilidade ≥ 95, boas práticas e
  SEO ≥ 90 barram; performance < 80 só avisa (oscila no runner). Relatórios no
  artefato `lighthouse` da execução. Local: `npx @lhci/cli autorun` com a stack
  de pé na porta 3000.
