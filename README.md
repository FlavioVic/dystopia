# DYSTOPIA

Loja de peças de PC e serviços técnicos (montagem, manutenção, formatação e
desenvolvimento de software), projetada e construída por **Flávio Victor** como
projeto de portfólio. O foco técnico é o checkout: uma **SAGA** orquestrada
sobre **RabbitMQ**, com outbox transacional, retentativa planejada, DLQ e
compensação — o pedido nunca fica pela metade.

**Demo:** <https://dystopia-fv.vercel.app> — conta de cliente
`cliente@dystopia.dev` / `cliente123`. Peças reais, preços fictícios, nada é
cobrado. No checkout, o modo demonstração deixa escolher o que o gateway
responde (aprovar, recusar, instável, fora do ar) para ver a saga reagir.

![Home da loja](docs/screenshots/home.webp)

## Destaques

- **Checkout em seis passos atômicos** (estoque, cupom, pagamento,
  confirmação, carrinho, aviso), cada um num serviço. A cobrança é o pivô:
  até ela, uma falha de vez desfaz os passos anteriores em ordem reversa;
  depois dela, os passos só andam para a frente — tentam de novo e, se não
  andarem, a saga para em `halted` para alguém retomar no painel.
- **RabbitMQ com outbox transacional**: a mensagem nasce no mesmo commit do
  pedido e um relay publica com *publisher confirm*. Retry com backoff em
  filas de espera (TTL + dead-letter exchange), DLQ com reprocessamento no
  painel admin, reconciliação automática.
- **Pagamentos em processo e banco próprios**, falando com a saga só por
  mensagem; cartão real pelo Stripe em modo de teste.
- **Concorrência tratada no banco**: carrinho e cadastro são uma instrução
  atômica (`INSERT … ON CONFLICT`), estoque sai com `UPDATE` condicional.
- **Busca full-text** do Postgres (português, sem acento, por prefixo,
  ordenada por relevância) com índice GIN; listagens paginadas.
- **Testado de verdade**: unitários, integração contra Postgres e RabbitMQ
  reais (broker fora, reconexão, consumidor que morre sem `ack`, estoque e
  carrinho sob concorrência, migrations com dados antigos) e navegador com
  Playwright em desktop e celular: compras (aprovada, recusada, instável, fora
  do ar com compensação da saga, com cupom, e pelo Stripe real em modo de
  teste), bordas do checkout (carrinho vazio, endereço inválido, cupom
  inexistente), conta, carrinho, orçamento, admin, isolamento entre clientes,
  exportação de dados (LGPD) e acessibilidade (axe, WCAG 2.1 AA). Testes de
  arquitetura impedem serviço de
  importar serviço, Server Action de escrever no banco ou abrir transação, a
  borda de conhecer a fila e action do admin sem checagem de papel.
- **Assistente com IA que usa o próprio sistema**: busca no catálogo, consulta
  o pedido de quem está logado e registra orçamento por ferramentas (tool
  calling), com a identidade vinda da sessão — nunca da conversa.
- **Vitrine com acabamento de produto**: transições entre páginas com o
  `<ViewTransition>` nativo do React 19 (zero biblioteca, sem furar a CSP) e
  clique mecânico nos botões do kit; tudo some com `prefers-reduced-motion`.
- **Pronto para ficar exposto**: CSP com nonce por request, limite de
  tentativas no login, login que não revela quais e-mails existem, sessão no
  banco (sair vale na hora, em qualquer aparelho), **MFA obrigatório no
  painel** (TOTP com códigos de recuperação) e o app conectando no banco com
  um usuário que não consegue apagar tabela.

## Telas

| Pedido confirmado: a saga passo a passo | Pagamento recusado: tudo desfeito |
|---|---|
| ![Pedido confirmado](docs/screenshots/pedido-confirmado.webp) | ![Pedido compensado](docs/screenshots/pedido-compensado.webp) |

| Painel de orquestração (`/admin/orquestracao`) |
|---|
| ![Orquestração](docs/screenshots/admin-orquestracao.webp) |

| Assistente com IA consultando o catálogo | E-mail de confirmação |
|---|---|
| ![Assistente](docs/screenshots/assistente.webp) | ![E-mail](docs/screenshots/email-compra.webp) |

| Serviços e orçamento | Portfólio |
|---|---|
| ![Serviços](docs/screenshots/servicos.webp) | ![Portfólio](docs/screenshots/portfolio.webp) |

| Produto com foto real e ficha técnica | Checkout com cupom |
|---|---|
| ![Produto](docs/screenshots/produto.webp) | ![Checkout](docs/screenshots/checkout.webp) |

| Painel admin | Celular |
|---|---|
| ![Admin](docs/screenshots/admin-dashboard.webp) | ![Celular](docs/screenshots/mobile-home.webp) |

Os prints são gerados contra um banco populado só pelo seed, com pedidos feitos
pelo próprio fluxo da loja num navegador de verdade (Playwright): uma compra
aprovada com cupom, uma recusada e uma com o gateway instável — por isso o
painel de orquestração mostra 2 de 3 concluídas e uma retentativa no passo de
pagamento. Quem escolhe a resposta do gateway é o modo demonstração
(`ALLOW_CHECKOUT_SIMULATION`). O do assistente é uma conversa real com o
modelo, no site publicado.

## Arquitetura

```
app/ + components/     UI e rotas (Server Components)
lib/actions            borda HTTP (Server Actions): valida (Zod) e chama o caso de uso
application/           casos de uso: checkout, orçamento, LGPD, ligar o MFA
saga/                  orquestração: ordem dos passos, retry, compensação
services/*             regra de negócio, uma responsabilidade por serviço
queue/                 outbox, relay, RabbitMQ, política de retry, DLQ
db/                    schema Drizzle + migrations
```

A dependência só aponta para baixo (borda → aplicação → saga → serviços →
banco), e isso é verificado por teste. O caminho de um pedido:

```mermaid
flowchart LR
    REQ(["request do checkout<br/>(grava pedido + saga e responde)"]) --> S1[1 · reserva estoque]
    S1 --> S2[2 · consome cupom]
    S2 -- "comando por mensagem<br/>(fila payments)" --> S3{{3 · cobra<br/>PIVÔ}}
    S3 -- "resposta por mensagem<br/>(fila saga)" --> S4[4 · confirma pedido]
    S4 --> S5[5 · limpa carrinho] --> S6[6 · avisa cliente] --> OK([pedido pago])

    S3 -. recusado .-> C2[devolve cupom] -.-> C1[devolve estoque] -.-> X([pedido cancelado])
    S4 -. "não andou depois<br/>de 8 tentativas" .-> H([parada: retomar no painel<br/>nunca estorna])
```

*As setas indicam ordem, não chamada síncrona: entre um passo e outro há uma
mensagem durável. Nada é "fire and forget" — quando o request responde, pedido
e mensagem já estão commitados juntos. A cobrança é o **pivô**: tudo que pode
falhar por regra (estoque, cupom) vem antes dela, e depois dela a saga só anda
para a frente.*

Detalhes em [`docs/SAGA-E-FILA.md`](docs/SAGA-E-FILA.md) (saga, fila,
pagamentos, garantias, observabilidade) e
[`docs/ARQUITETURA.md`](docs/ARQUITETURA.md) (invariantes e como estender).

## Stack

Next.js 16 (App Router, Server Actions) · TypeScript · PostgreSQL + Drizzle ·
RabbitMQ (`amqplib`) · Zod · Tailwind CSS v4 · `node:test` + Playwright.

Orquestrador, relay da outbox, política de retry e logger são do projeto — é
onde está o interesse do portfólio. O Stripe é chamado por `fetch`, sem SDK.

## Rodando

A stack inteira (banco, broker, migrations, app, worker e pagamentos):

```bash
docker compose --profile app up -d --build
docker compose --profile app run --rm migrate npm run db:seed
# loja em http://localhost:3000 · painel do RabbitMQ em http://localhost:15672
```

Para desenvolver, só a infraestrutura sobe em container:

```bash
cp .env.example .env              # já aponta para o compose (5544, senhas de dev)
npm install
docker compose up -d              # Postgres (5544) + RabbitMQ (5672)
PAYMENTS_DATABASE_CREATE=1 npm run db:migrate && npm run db:seed   # loja + banco de pagamentos
npm run dev                       # app em http://localhost:3000
npm run worker                    # outro terminal: filas saga e notifications
npm run worker:payments           # outro terminal: processo de pagamentos
```

O Postgres do compose é o 18, a versão da produção. Quem tem um volume criado
quando o compose usava o 16 precisa recomeçar o banco local uma vez: o 18 não
abre os arquivos do 16 e guarda os dados em outro caminho dentro do volume.
`docker compose down -v` apaga os volumes; depois, `docker compose up -d` e
as migrations e o seed de novo (os bancos de teste o `npm test` recria
sozinho).

Contas do seed local: `admin@dystopia.dev` / `admin123` e
`cliente@dystopia.dev` / `cliente123`. No primeiro login o admin cadastra um
app autenticador (QR em `/conta/seguranca`); o painel não abre sem ele. Contra banco remoto o seed se recusa a
rodar sem confirmação explícita e senha de admin forte.

Antes de commitar, `npm run lint` e `npx tsc --noEmit` precisam ficar limpos.
A formatação é do Prettier: `npm run format` escreve e `npm run format:check`
só confere. A config (`.prettierrc.json` + `.editorconfig`) foi calibrada para
casar com o estilo que o código já usava, e a reformatação em massa saiu
sozinha, num commit só (#71).

## Testes

```bash
npm test             # unitários + integração (Postgres e RabbitMQ reais)
npm run test:unit    # só o que não precisa de banco
npm run test:e2e     # navegador, contra a loja rodando (ver playwright.config.ts)
```

O runner cria e migra um banco próprio (`dystopia_test`) e isola as filas num
prefixo próprio, com filas de espera de milissegundos — o retry passa de
verdade pelo broker. Os testes verificam efeito, não chamada: depois de um
caminho triste, a asserção é "o estoque voltou, a cobrança foi estornada, o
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

## Decisões técnicas

**SAGA em vez de uma transação só.** A transação cobre só o banco; pagamento,
e-mail e integrações não fazem `ROLLBACK`. Cada passo é atômico e tem
compensação explícita — em vez de pedido pago sem estoque ou estoque baixado
sem cobrança.

**RabbitMQ com outbox.** A saga precisa de fila de trabalho: `ack` por
mensagem, reentrega quando o consumidor morre, atraso para retry e DLQ — o
modelo nativo do RabbitMQ. Kafka é um log (ótimo para stream com replay), sem
`ack` por mensagem nem atraso nativo. E publicar a partir de uma transação
exige outbox com qualquer broker; sem ela é *dual write*.

**Drizzle.** SQL explícito e tipado a partir do schema, sem engine binária, e
migrations geradas em SQL que dá para revisar — o que importa num projeto que
depende de `FOR UPDATE SKIP LOCKED`, índice parcial, `NULLS NOT DISTINCT` e
índice GIN sobre expressão.

**Serviços no mesmo deploy.** O custo de operar cada serviço separado não se
paga aqui; o de não ter fronteira, sim. As fronteiras são reais (sem import
cruzado, verificado por teste) e pagamentos já é separado de verdade: processo,
banco e outbox próprios, e a loja só sabe dele o que chega por mensagem.

## Segurança

O que protege a loja exposta na internet, e onde cada coisa mora:

| Ameaça | Defesa |
|---|---|
| Força bruta de senha | Dois limites no login (`application/login.ts`), contados no Postgres com UPSERT atômico (`services/rate-limit`) — em serverless um contador em memória seria dividido entre instâncias. **Por IP** (10 / 15 min; cadastro 5 / h): o IP só vem de header escrito pela borda da Vercel ou pelo proxy (`TRUST_PROXY_HEADERS`), então o cliente não forja um contador novo. **Por conta** (10 falhas / 15 min e 50 / dia), contra o ataque distribuído em que cada IP tenta poucas vezes: no navegador onde o dono já entrou (cookie `known_device`, padrão "device cookies" da OWASP), as falhas contam à parte, e o ataque não tranca o dono |
| Descobrir quais e-mails têm conta | Login responde a mesma mensagem e no mesmo tempo: e-mail inexistente compara contra um hash bcrypt real |
| Senha esquecida (e o link como alvo) | "Esqueci minha senha" no desenho da OWASP (`application/password-reset.ts`): a tela responde igual exista a conta ou não, e o trabalho acontece depois da resposta (nem o tempo entrega); o link vale 30 min e uma vez só (`DELETE ... RETURNING`), o banco guarda só o hash, e o e-mail sai sem ser gravado na tabela de notificações (o link é credencial). Trocar a senha derruba todos os logins abertos e esquece os aparelhos conhecidos. Limite por IP e por e-mail |
| CSRF | Server Actions só aceitam POST e o Next compara `Origin` com `Host`; cookie `SameSite=lax` |
| Sessão roubada ou esquecida aberta | Sessão é linha no banco (`services/sessions`): o cookie `httpOnly`/`secure` leva 32 bytes aleatórios e o banco guarda só o SHA-256 deles. Sair apaga a linha — o cookie copiado morre na hora; "sair dos outros aparelhos" em `/conta/seguranca`. Validade de 7 dias, sem renovação |
| Senha do admin vazada | **MFA obrigatório no painel** (`services/mfa`): TOTP (RFC 6238, testado com os vetores do RFC), segredo cifrado no banco (AES-256-GCM, ligado ao id da conta), código que não vale duas vezes nem em dois logins simultâneos (UPDATE condicional), 10 códigos de recuperação de uso único, limite de 5 tentativas / 15 min e 20 / dia **por origem** (`application/mfa.ts`): quem só tem a senha tranca os navegadores desconhecidos, não o navegador onde o dono já passou pelo código, e o código de recuperação (80 bits, contado por IP) entra durante a trava |
| Conta alta no provedor do assistente | Limite por IP (20 / 10 min e 40 / dia) e um **teto do site** (200 mensagens / 24 h, `ASSISTANT_DAILY_BUDGET`) no mesmo contador atômico do Postgres (`lib/assistant/budget.ts`). No teto, o provedor não é chamado, a pessoa recebe um aviso e o painel acusa um alerta crítico, que vira e-mail pelo cron |
| Admin rebaixado mantendo acesso | Papel e MFA são relidos do banco a cada request (uma query: sessão + usuário + MFA) |
| Injeção de SQL ou `DATABASE_URL` vazada | O app conecta como `dystopia_app` (`src/db/app-role.ts`): só SELECT/INSERT/UPDATE/DELETE. Não apaga, cria nem esvazia tabela (provado em `tests/integration/db-app-role.test.ts`); migrations rodam com outra conexão, a do dono |
| Ver/alterar dado alheio | Toda action de endereço, carrinho, pedido e avaliação filtra pelo dono; action do painel chama `ensureAdmin()` |
| Clickjacking e afins | `frame-ancestors 'none'`, `X-Frame-Options`, `nosniff`, HSTS, `Referrer-Policy` (`next.config.ts`) |
| Senha de demo em produção | O seed recusa banco remoto sem `SEED_ALLOW_REMOTE=1` e uma `SEED_ADMIN_PASSWORD` forte |

Limite por conta tem um risco conhecido: quem sabe o e-mail de alguém erra a
senha de propósito e tranca a conta. Por isso o bloqueio vale só para
aparelhos desconhecidos — no navegador onde o dono já entrou, o login segue
liberado (e quem redefine a senha pelo link de e-mail passa a ter o
navegador conhecido). O código do autenticador do admin segue a mesma ideia:
quem tem só a senha tranca os navegadores desconhecidos, não o do dono. E-mail
sem conta é contado igual, para a resposta não
revelar quais existem. A conta demo fica fora do limite por conta: a senha dela está
publicada em `/sobre`. O cadastro ainda diz "já existe uma conta com esse
e-mail" — é a troca usual por uma mensagem útil, e o limite de 5 por hora
torna a varredura impraticável.

## Documentação

- [`docs/SAGA-E-FILA.md`](docs/SAGA-E-FILA.md) — checkout, fila, pagamentos, garantias e observabilidade
- [`docs/ARQUITETURA.md`](docs/ARQUITETURA.md) — camadas, invariantes, convenções e como estender
- [`docs/DECISOES.md`](docs/DECISOES.md) — por que cada escolha (saga, RabbitMQ, outbox, sessão no banco, MFA...), o que ficou de fora e o preço pago
- [`docs/SEGURANCA.md`](docs/SEGURANCA.md) — revisão de segurança: o que foi olhado (OWASP Top 10 2025, ASVS 5.0), o que foi corrigido e os riscos aceitos
- [`docs/DEPLOY.md`](docs/DEPLOY.md) — Vercel + Neon + CloudAMQP, custo zero
- [`docs/AWS.md`](docs/AWS.md) — 2º ambiente na AWS em Pulumi (ECS Fargate, CloudFront, OIDC), custo zero com créditos, sobe e desce pelo Actions
- [`docs/RECUPERACAO.md`](docs/RECUPERACAO.md) — o que fazer quando dá errado: deploy, dado apagado, fila, segredo vazado, admin sem celular
- [`docs/FUNCIONALIDADES.md`](docs/FUNCIONALIDADES.md) — identidade visual, conta, painel admin e modelagem do banco

## Roadmap

O que vem depois mora junto do assunto, em quatro listas curtas. Este índice
só aponta para elas:

- [Backlog de refinamento](docs/ARQUITETURA.md#backlog-de-refinamento) — código: camadas de `src/lib/`, orquestrador, flags mais estritas do TypeScript
- [O que eu faria com mais tempo ou tráfego](docs/DECISOES.md#o-que-eu-faria-com-mais-tempo-ou-tráfego) — produto e operação da loja
- [Próximos passos](docs/AWS.md#próximos-passos) — o ambiente AWS
- [Hardenings propostos](docs/SEGURANCA.md#hardenings-propostos-não-aplicados-risco-x-ganho) — segurança: o que foi avaliado e não aplicado, com o motivo
