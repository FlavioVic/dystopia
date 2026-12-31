# Segurança

## Defesas em vigor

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
sem conta é contado igual, para a resposta não revelar quais existem. A conta
demo fica fora do limite por conta: a senha dela está publicada em `/entrar` e
em `/sobre`. O cadastro ainda diz "já existe uma conta com esse e-mail" — é a
troca usual por uma mensagem útil, e o limite de 5 por hora torna a varredura
impraticável.

## A revisão

Revisão de ponta a ponta feita em novembro de 2026: o que foi olhado, o que
estava bom, o que foi corrigido e o que ficou de fora de propósito. Serve
para quem revisa o projeto e para a próxima revisão saber de onde partir.

## Como foi feita

- **Referências:** OWASP Top 10 2025, OWASP ASVS 5.0, NIST SP 800-63B
  (senhas) e os cheat sheets da OWASP de sessão, senha e recuperação.
- **Falhas conhecidas da stack:** os avisos de segurança do Next.js e do
  React de 2026 (o pacote de outubro tem dois RCE críticos), mais `npm audit`.
- **Código:** cada porta de entrada lida uma por uma: as 42 Server Actions
  (toda função exportada de um arquivo `"use server"` é endpoint público), as
  3 rotas de API, o `proxy.ts`, sessão e MFA, upload de foto, assistente,
  otimizador de imagem, e-mails, SQL, logs, Dockerfiles, workflows e as
  configurações do repositório.
- **Produção:** os achados de borda foram testados contra o site no ar
  (com requisição comum, nada destrutivo).

## Achados e correções

| # | Gravidade | Achado | Correção |
|---|---|---|---|
| 1 | Alta | Repositório público com secret scanning, push protection, alertas do Dependabot e CodeQL desligados; o Dependabot só olhava as actions | Tudo ligado; Dependabot também para npm (raiz e `infra/`) e Docker |
| 2 | Alta | A conta demo (senha publicada em `/sobre`) podia ser excluída por qualquer visitante, e publicar avaliação em nome da loja | Exclusão e avaliação recusadas para ela; checkout e agenda dela avisam para não usar dado real |
| 3 | Alta | "Baixar meus dados" e "excluir conta" puxavam orçamentos mandados **sem login** com o mesmo e-mail. Como o cadastro não confirma o e-mail, quem criasse conta com o e-mail de outra pessoa lia ou apagava o que ela mandou | O vínculo é só pela conta (`userId`) |
| 4 | Média | Limite por IP furável com IPv6: um cliente tem um bloco /64 inteiro (2^64 endereços) e ganharia um contador novo a cada endereço | IPv6 conta pelo bloco /64 (`lib/request-ip.ts`) |
| 5 | Média | O otimizador de imagem aceitava `*.public.blob.vercel-storage.com`, o Blob de **qualquer** conta da Vercel (proxy de imagem alheia na nossa cota), e tinha SVG liberado | Só o store da loja (`lib/blob-host.ts`); `dangerouslyAllowSVG` desligado (as placas `.svg` já saíam direto) |
| 6 | Média | Senha sem teto de 72 bytes (o bcrypt ignora o resto: duas senhas longas com o mesmo começo valiam igual) e sem checagem de senha vazada | Teto de 72 bytes na senha nova; checagem no Pwned Passwords (abaixo) |
| 7 | Baixa | O token da sessão não mudava ao concluir o código do MFA | Token novo na conclusão (OWASP: novo token a cada mudança de privilégio) |
| 8 | Baixa | Cookie do carrinho sem `Secure`; agenda de endereços sem teto | `Secure` em produção; teto de 20 endereços, com mensagem no checkout |
| 9 | Baixa | Log sem máscara para campo sensível; sem `Cross-Origin-Opener-Policy` | Campo com nome de segredo sai `[omitido]`; COOP `same-origin` |
| 10 | Higiene | Next 16.4.3 e React 19.2.8 | Next 16.4.4 e React 19.2.9 |

Sobre o item 10: o RCE de outubro nos Server Components
([GHSA-xqc2-xf4c-x3h3](https://github.com/react/react/security/advisories/GHSA-xqc2-xf4c-x3h3),
CVSS 9.5) **não atingia o site**. No App Router o Next usa a própria cópia do
React (`next/dist/compiled`), corrigida desde a 16.4.1, e a falha só é
alcançável com Cache Components (`use cache`), que o projeto não usa.

### Senha vazada (Pwned Passwords)

Senha nova (cadastro, redefinição e troca logado) é conferida no
[Pwned Passwords](https://haveibeenpwned.com/Passwords), do Have I Been Pwned,
com mais de 900 milhões de senhas de vazamentos. É o que o NIST pede
(800-63B, 3.1.1.2) e o que GitHub, 1Password e Okta usam.

- **k-anonimato:** a senha nunca sai do servidor, nem o hash inteiro. Só os 5
  primeiros caracteres do SHA-1 vão para a API, que devolve todos os sufixos
  que começam com eles; a comparação acontece aqui. O cabeçalho `Add-Padding`
  mistura respostas falsas para o tamanho da resposta também não entregar
  nada.
- **Se a API cair, a senha passa** e o log avisa: o cadastro não depende de
  um serviço de fora estar de pé.
- **Só depois de um filtro:** limite por IP no cadastro, link válido na
  redefinição, senha atual certa (com teto por conta) na troca logado. Sem
  isso, o site viraria proxy de consulta em massa.
- Código: `services/accounts/pwned-passwords.ts` e
  `application/password-policy.ts`. Consta na política de privacidade como
  operador.

## O que já estava bom

Mapa contra o OWASP Top 10 2025, para quem revisa:

- **A01 — Controle de acesso.** Toda action do painel (`lib/actions/admin.ts`)
  começa com `ensureAdmin()` (papel admin **e** autenticador), e o teste de
  arquitetura confere a primeira linha de cada função exportada desse arquivo.
  As actions do autenticador (`lib/actions/security.ts`) checam só o papel
  (`requireAdminAccount`), de propósito: é por elas que o admin ainda sem MFA
  cadastra o dele. Toda página do `/admin` chama `requireAdmin()` por conta
  própria, não só o layout (layout não roda de novo na navegação do App
  Router). Dado de cliente é sempre filtrado pelo usuário da sessão ou pelo
  cookie do carrinho, e um pedido de outra pessoa dá 404. O assistente tira a
  identidade do cookie, nunca do corpo.
- **A02 — Configuração.** CSP com nonce por request e `strict-dynamic`,
  HSTS, `frame-ancestors 'none'`, `nosniff`, sem `X-Powered-By`. A rota do
  cron fica fechada sem o segredo e compara em tempo constante.
- **A03 — Cadeia de dependências.** Actions de terceiros presas pelo hash do
  commit; containers sem root (`USER node`).
- **A04 — Criptografia.** bcrypt na senha; segredo do autenticador cifrado
  com AES-256-GCM; token de sessão, de redefinição e de aparelho guardados só
  como SHA-256.
- **A05 — Injeção.** Todo SQL passa pelo Drizzle com parâmetro (os `sql\`\``
  interpolam valor, não texto). JSON-LD escapa `<`; e-mail escapa HTML.
- **Tamanho de entrada.** Todo texto livre tem teto no Zod (`.max()`) **e** o
  mesmo teto na coluna (`varchar(n)`). Sem isso, um e-mail gigante passava pela
  validação e estourava o índice único btree do Postgres (~2704 bytes) no
  `INSERT` → 500 não tratado num endpoint público (cadastro). Os dois lados
  ficam presos pelo teste `schema-column-limits`.
- **A07 — Autenticação.** Sessão no banco (sair derruba na hora), MFA com
  proteção contra reúso do código, limite por IP e por conta com aparelho
  conhecido, hash falso para e-mail inexistente (o tempo não revela a conta),
  recuperação de senha no desenho da OWASP.
- **A08 — Integridade.** Upload de foto decidido pelos bytes, sem SVG, com
  teto de tamanho; chave do arquivo validada contra `..`.
- **A09 — Log e alerta.** Log estruturado, alerta de outbox parada e de saga
  travada no painel (e, desde a quarta rodada, do teto do assistente).
- **A10 — Condição excepcional.** Erro de regra vira mensagem; erro inesperado
  mostra só o digest. O limitador é um UPSERT atômico (sem corrida entre
  tentativas simultâneas).

## Riscos aceitos

Ficaram de fora de propósito, com o porquê:

- **Cadastro sem confirmar o e-mail.** O Resend está em sandbox (sem domínio
  próprio, todo e-mail vai para a caixa da loja), então um e-mail de
  confirmação não chegaria a ninguém. O que dependia do e-mail ser da pessoa
  (item 3) deixou de depender. Com domínio, o próximo passo é confirmar.
- **O cadastro diz se o e-mail já tem conta.** É a troca comum (avisar quem
  esqueceu que já tem conta); o limite por IP, agora por /64 no IPv6, segura a
  varredura.
- **A conta demo é compartilhada.** É o que deixa o visitante testar uma
  compra sem cadastro. O que ela publicaria foi fechado, e o orçamento pedido
  nela nasce sem dono (achado 12); endereço e pedido continuam visíveis para
  o próximo visitante, com aviso na tela.
- **O teto do assistente pode ser esgotado de propósito.** Com 5 IPs (40
  mensagens por dia cada) alguém desliga o assistente para todos até a janela
  de 24 h virar. É a troca: a conta do provedor tem teto, e a disponibilidade
  do assistente paga por isso. O painel avisa a 80% e o alerta crítico, no
  teto; quem opera decide se sobe o teto (visita de verdade) ou espera
  (abuso). O resto da loja não depende dele.
- **Código de recuperação conta por IP.** Num IP compartilhado com quem
  ataca (CGNAT), o dono divide esse contador (10 a cada 15 min). É a mesma
  troca do limite por IP do login.
- **Cookie do aparelho do dono copiado.** Quem tiver o cookie `known_device`
  de um navegador que já passou pelo código ganha o contador do código
  daquele aparelho (20 por dia). Isso exige o navegador do dono, porque o
  cookie é `httpOnly`. Redefinir a senha esquece o aparelho (achado 15).
- **`style-src 'unsafe-inline'` na CSP.** Há atributo `style` no React, que
  nonce não cobre. Script, que é o que importa, só roda com nonce.
- **Argumento das actions do painel sem checagem de tipo.** O TypeScript não
  vale em tempo de execução, mas só um admin com autenticador chega lá, e o
  efeito de um valor estranho é inofensivo (o serviço só grava o que conhece).
- **Dependabot zerado também na ferramenta (eram 2 moderados, risco aceito
  até 2026-11-11).** Os dois eram dependência de desenvolvimento transitiva,
  sem caminho para o site: `esbuild` 0.18 (o servidor de desenvolvimento
  dele responde a pedido de qualquer site) preso num pacote antigo
  (`@esbuild-kit`) dentro do drizzle-kit, e `minimatch` 10 (DoS com padrão
  de glob feito para isso) no eslint 10 e no typescript-eslint, cuja
  correção (11.0.1) é uma major que eles ainda não pedem. Como o upstream
  não tinha previsão, os dois foram fechados por `overrides` no
  `package.json`: `esbuild ^0.25` dentro do `@esbuild-kit/core-utils` e
  `minimatch ^11.0.1` só para quem pedia a faixa vulnerável (`>=7 <11.0.1`
  — os plugins do eslint no 3.x ficam como estão). Validação: lint, tsc,
  `drizzle-kit generate` e a suíte na CI; `npm audit` com 0 vulnerabilidades.
  Na `infra/`, o Pulumi 3.274 (#59) já tinha tirado o `glob` e o
  `minimatch` vulneráveis.
- **Padrões genéricos e checagem de validade do secret scanning.** São do
  plano pago do GitHub. Os padrões dos provedores (Stripe, Resend, AWS...)
  e a push protection estão ligados.

## Primeira análise do CodeQL

A primeira rodada (conjunto `security-extended`, na `main`) levantou 6
alertas. Nenhum era falha explorável:

- **`js/path-injection` (2) em `lib/media-storage.ts`:** a chave do arquivo
  já passava por `safeMediaKey` (só `[a-z0-9_-]`, sem `..`) e o id do produto
  por UUID, mas o CodeQL não enxerga a validação dentro de outra função.
  Ganhou a segunda trava no padrão que ele reconhece: o caminho resolvido tem
  que continuar dentro da pasta.
- **`js/insecure-temporary-file` (1), mesmo arquivo:** o `docker-compose.yml`
  grava as fotos em `/tmp/dystopia-uploads`, mas isso é dentro do container,
  sem outro usuário para plantar um link. Na Vercel as fotos vão para o Blob.
- **`js/insufficient-password-hash` (2):** SHA-256 de token aleatório de 256
  bits (link de redefinição) e de chave do limite de tentativas, não de
  senha. Para token de alta entropia, hash rápido é o certo; senha usa
  bcrypt. Descartados como falso positivo, com o motivo no alerta.
- **`js/incomplete-url-substring-sanitization` (1):** um `.includes()` num
  array dentro de teste. Descartado como "usado em teste".

## Segunda rodada — pentest de novembro de 2026

Pentest autorizado do dono, em localhost isolado (nada contra produção).
Partiu desta página para não repetir o já corrigido e procurar o que faltava:
SAST de toda a borda de novo (as Server Actions, as 3 rotas de API, `proxy.ts`,
sessão, MFA, limite de tentativas, aparelho conhecido, cripto, SQL, e-mails,
redirecionamentos, pontos de XSS) e testes ATIVOS contra a stack local
(cabeçalhos, cron, origem do assistente, travessia de caminho na mídia).

### Achado e correção

| # | Gravidade | Achado | Correção |
|---|-----------|--------|----------|
| 11 | Baixa | A **troca** de senha pelo link (`resetPasswordWithLink`) não tinha limite por IP — só o **pedido** do link tinha. A rota é pública e gasta o token: sem teto, ela vira um oráculo de "este token vale?" varrível sem parar. O token tem 256 bits de acaso (adivinhar é inviável na prática), então é defesa em profundidade — mas a OWASP (Forgot Password Cheat Sheet, ASVS 5.0 V2.2.1) pede anti-automação em TODO passo da recuperação, não só no pedido. |

**Repro (antes):** `POST` na Server Action de `/entrar/redefinir` com tokens
inventados, em sequência, sem nunca ser barrado — cada tentativa é uma consulta
ao banco e, com token válido, uma consulta ao Pwned Passwords.

**Correção:** limite por IP na troca, com chave e contador próprios
(`password-reset-attempt:ip:<ip>`, à parte do pedido para um não gastar a cota
do outro), conferido **antes** de tocar no banco. Padrão de 10/h (um pouco acima
do pedido: quem erra a senha nova — vazada ou que não confere — tenta de novo no
mesmo link), ajustável por `PASSWORD_RESET_SUBMIT_LIMIT_PER_HOUR` e inflado na
stack do compose como os demais. Código em `application/password-reset.ts`
(`limitPasswordResetAttempts`) e `lib/actions/password-reset.ts`; teste em
`tests/integration/password-reset.test.ts`.

### O que foi testado ao vivo (e passou)

- **Cabeçalhos** em toda resposta: CSP com nonce por request + `strict-dynamic`,
  HSTS, `X-Frame-Options: DENY`, `frame-ancestors 'none'`, `nosniff`,
  `Referrer-Policy`, `Permissions-Policy`, `Cross-Origin-Opener-Policy:
  same-origin`, `Cache-Control: no-store` (toda página é dinâmica — lê sessão),
  sem `X-Powered-By`.
- **Cron** (`/api/cron/fila`): 401 sem o Bearer e com o Bearer errado; fechado
  quando `CRON_SECRET` não está definido; a comparação é em tempo constante.
- **Assistente** (`/api/assistente`): chamada de outra origem e sem `Origin`
  recusada; a identidade sai da sessão, nunca do corpo (ver `assistant/tools.ts`).
- **Mídia** (`/api/midia/[...key]`): `../`, travessia aninhada, `.svg` e `.php`
  todos 404 — `safeMediaKey` só aceita `[a-z0-9_-]` com extensão de imagem, e o
  caminho resolvido tem que ficar dentro da pasta.
- **Controle de acesso**: toda página de `/admin` chama `requireAdmin()` por
  conta própria; toda Server Action do painel (`lib/actions/admin.ts`) começa
  com `ensureAdmin()` (o teste de arquitetura confere esse arquivo);
  pedido/endereço/favorito/avaliação são sempre filtrados pelo usuário da
  sessão, e o número do pedido de outra conta dá 404 (sem revelar que
  existe). O assistente respeita a mesma fronteira.
- **SQL**: todo acesso passa pelo Drizzle com parâmetro; os poucos `sql\`\``
  interpolam valor (inclusive a busca full-text, que sanitiza o termo antes de
  virar `to_tsquery`), nunca texto.
- **Cripto**: TOTP compara em tempo constante e grava o passo usado (sem reúso);
  o segredo do autenticador é AES-256-GCM com o id do usuário como dado
  autenticado e `authTagLength` fixo; senha é bcrypt com teto de 72 bytes e
  checagem de vazamento.

### Hardenings propostos (não aplicados, risco x ganho)

- A **página** `GET /entrar/redefinir?token=` também diz se o token vale, sem
  limite. Fica aceito pela entropia de 256 bits (igual à sessão): varrer é
  inviável, e barrar um GET de navegação atrapalharia quem abre o link legítimo.
- `validateCoupon` confirma se um código existe para quem não está logado
  (limitado a 30/10 min por IP). Aceito: é o preview do checkout, e cupom não é
  segredo.
- `Cross-Origin-Resource-Policy: same-origin` foi descartado: o cliente de
  e-mail carrega `/email/lockup.png` de outra origem e os buscadores carregam a
  og:image — o CORP quebraria os dois.
- O contador por IP do login não é devolvido no acerto (só o da conta). É
  conservador de propósito; em IP compartilhado (CGNAT) é um trade-off de
  disponibilidade conhecido, não uma falha.

## Terceira rodada — revisão de dezembro de 2026

Revisão de código (sem tocar em produção) a partir desta página, olhando o que
mudou desde novembro e o que as rodadas anteriores tomaram como certo.

| # | Gravidade | Achado | Correção |
|---|-----------|--------|----------|
| 12 | Média | **Orçamento feito na conta demo vazava para o próximo visitante.** O orçamento (nome, e-mail, telefone) ficava ligado a quem estava logado, inclusive à demo, cuja senha é pública; o download de dados (`/conta/dados`) da demo trazia todos. O risco aceito da conta compartilhada falava só de endereço e pedido. | O caso de uso (`application/service-requests.ts`, o mesmo para o formulário e o assistente) grava o orçamento sem dono quando a conta é a demo, e o download da demo não traz orçamentos — nem os gravados antes da correção. Teste em `tests/integration/account-privacy.test.ts`. |
| 13 | Baixa | **A página `/portfolio` saía sem a CSP com nonce.** O matcher do `proxy.ts` excluía `portfolio` (a pasta de imagens em `public/`) sem a barra, e o prefixo pegava a página junto: ela recebia só o `frame-ancestors` do `next.config.ts`. Sem ponto de injeção hoje (o conteúdo é estático), mas sem a rede de proteção. | Pastas de `public/` no matcher vão com a barra (`images/`, `portfolio/`). Teste unitário do matcher em `tests/unit/csp.test.ts`, e o e2e de cabeçalhos confere `/portfolio` além da home. |

## Quarta rodada — auditoria de dezembro de 2026

Uma auditoria apontou três riscos em aberto: custo do assistente sem teto
global, troca de senha que não tirava quem já estava dentro e MFA do admin
trancável por quem tem só a senha. Os três foram conferidos no código antes da
correção, e cada correção começou por um teste que falhava pelo motivo certo
(integração contra o Postgres).

| # | Gravidade | Achado | Correção |
|---|-----------|--------|----------|
| 14 | Média | **O assistente não tinha teto de custo para o site**, só o limite por IP (20 a cada 10 min). Muitos visitantes, ou um robô com muitos IPs, mandavam mensagens sem fim para o provedor do modelo, que cobra da conta da loja. Um IP sozinho, em rajadas, chegava a 2.880 mensagens por dia, e cada uma custa até 5 chamadas ao modelo. | **Teto do site** de 200 mensagens em 24 h (`ASSISTANT_DAILY_BUDGET`), contado no mesmo UPSERT atômico do limite por IP (`lib/assistant/budget.ts`), e uma janela diária por IP (`ASSISTANT_LIMIT_PER_DAY`, 40): um IP sozinho não esgota o teto dos outros, e mensagem barrada por IP não gasta o teto. Estourou: resposta amigável (503) **sem chamar o provedor**, e o alerta crítico `assistant-budget` aparece no painel e vira e-mail pelo cron (`lib/observability.ts`). Testes em `assistant-handler`, `ops-alerts`, `rate-limit` e `observability`. |
| 15 | Baixa | **Redefinir a senha não esquecia os aparelhos conhecidos.** As sessões já caíam na mesma transação (decisão 19): essa parte do apontamento já estava resolvida. O cookie `known_device` copiado antes da troca, não. Ele não autentica, mas escolhe o contador do login: quem o tinha seguia chutando a senha **nova** no contador do aparelho (10 a cada 15 min, sem teto diário), fora do limite da conta (50 por dia). | `resetPassword` apaga os aparelhos da conta (`forgetDevices`) na mesma transação que troca a senha e derruba as sessões; o navegador de quem redefiniu ganha um aparelho novo. Teste em `password-reset`. |
| 16 | Média | **Quem tinha só a senha do admin trancava o MFA dele por 24 h.** O limite do código (5 a cada 15 min, 20 por dia) era só por conta, contado antes de conferir, e valia também para o código de recuperação: bastavam 20 códigos errados, de qualquer IP, para o dono não entrar nem com o código certo nem com o de recuperação. As telas de segurança (códigos novos, celular novo) dividiam o mesmo contador. | Contador **por origem** (`application/mfa.ts`): navegador desconhecido segue no contador da conta; o navegador onde o dono já passou pelo código (`known_devices.second_factor_at`, migration 0023) tem contador próprio; o código de recuperação conta por IP e entra durante a trava. A tela diz qual caminho segue aberto. Testes em `mfa-limits` e `login`. |

### Por que a trava do MFA por origem não reabre a força bruta

O código tem 6 dígitos, e a tolerância de um passo para cada lado aceita 3
códigos por tentativa: cada chute acerta com chance de 3 em 1 milhão.

- **Quem não é o dono continua no teto de antes:** 20 chutes por dia,
  somando todos os IPs e navegadores desconhecidos. São no máximo 6 em 100 mil
  por dia, cerca de 2% num ano inteiro de ataque, e a senha trocada encerra o
  ataque.
- **O contador próprio só existe onde o código já foi acertado.** O
  aparelho ganha a marca no login que passou pelo código, e nunca pela senha
  nem pelo link de redefinição. Sem essa marca, quem tivesse a senha e o
  e-mail ganharia um contador novo a cada redefinição (3 por hora), umas 36
  vezes mais chutes por dia. Copiar o cookie do dono exige o navegador dele
  (`httpOnly`), e mesmo assim são 20 por dia ali. A troca de senha esquece o
  aparelho (achado 15).
- **O código de recuperação não precisa do teto da conta.** São 10 códigos
  de 80 bits: cada chute acerta com chance de 10 em 2^80 (cerca de 10^-23).
  Nem 10^12 chutes chegam a 10^-11. Por isso ele conta por IP, só contra
  automação. A classificação entre código e recuperação é a mesma do
  verificador (`secondFactorKind`), então um código de 6 dígitos digitado
  com hífen não escapa do limite: ele vira tentativa de recuperação e nunca
  vale como código.

**Alternativas descartadas.**

- *Só por IP, ou por sessão de login:* quem ataca tem a senha, então troca
  de IP e abre sessão pendente à vontade (o login certo devolve a vaga da
  conta). O chute no código voltaria a não ter teto.
- *Atraso crescente:* em serverless, segurar a resposta custa tempo de
  função, e o atacante mantém a conta no atraso máximo. A negação de serviço
  continuaria, só mais lenta.
- *CAPTCHA:* mais um serviço externo e um script de terceiro na CSP, pelo
  mesmo motivo da decisão 18.

### Hardenings propostos (não aplicados, risco x ganho)

- **Contar o teto do assistente em tokens**, lendo o `usage` de cada
  resposta, em vez de mensagens. Seria mais exato, mas cada provedor devolve o
  uso de um jeito, e o pior caso por mensagem já é limitado (5 chamadas, 1.200
  tokens de saída cada, histórico com teto).
- ~~**Aviso a 80% do teto**, antes do crítico.~~ Feito: aviso no painel (sem
  e-mail) a partir de 80%, com o que resta e quando o teto vira. Antes, o painel
  só acusava quando o teto acabava.
- ~~**Troca de senha logado**~~ — feito (`application/password-change.ts`),
  com o mesmo efeito da troca pelo link: derruba as outras sessões, esquece os
  aparelhos e anula os links pendentes. A sessão de quem troca fica. Pede a
  senha atual, com teto de 5 tentativas a cada 15 min por conta (senão a
  sessão aberta viraria um jeito de testar senhas fora do limite do login). A
  conta demo não troca.

## Como manter

- **Dependências:** o "Dependabot security updates" abre PR na hora em que
  sai um alerta; o resto chega agrupado toda segunda. A versão principal do
  Node não vem por ele: é uma só em todo lugar (o `engines` do
  `package.json`, que a Vercel e a CI leem, os Dockerfiles e o
  `@types/node`) e muda à mão, nos três juntos, quando a Vercel suportar.
  A versão principal do TypeScript também não vem: ela espera o
  typescript-eslint, que roda no lint, aceitar a versão nova (o TS 7 ainda
  não é aceito).
- **Segredos:** push protection barra o push com chave conhecida; o secret
  scanning varre o histórico.
- **Código:** o CodeQL (conjunto `security-extended`) roda em todo PR.
- **Ao escrever código novo:** Server Action é endpoint público (checar
  quem chama e validar argumento), dado de pessoa vem da sessão (nunca do
  formulário), segredo não vai para o log, e e-mail só identifica alguém
  depois de confirmado.
