# Deploy

A demo pública roda **de graça**, em três lugares:

| Peça | Onde | Por quê |
|---|---|---|
| App web + worker embutido | **Vercel** (Hobby) | serverless; drena a fila depois dos requests (ver abaixo) |
| Postgres | **Neon** (Free) | Postgres gerenciado; só acorda quando alguém usa o site |
| RabbitMQ | **CloudAMQP** (Little Lemur, grátis) | broker gerenciado, AMQP com TLS |

Os dois em US East (Neon `us-east-1`, Vercel `iad1`): cada página faz várias
queries, e a distância até o banco pesa mais que a distância até o visitante.

## Worker embutido (`INLINE_WORKER=1`)

Um worker de pé (`npm run worker` num container) precisa de um host pago
rodando o tempo todo — e o relay dele consulta a outbox a cada 500 ms, então o
banco serverless nunca dormiria e a cota grátis do Neon acabaria no meio do
mês. Então, na demo, ninguém fica de pé, e a fila é consumida **por pull**
(`basic.get`) em vez de push:

- **o checkout** avança a saga até o pagamento (como sempre) e, depois de
  responder (`after()`), publica a outbox e drena as filas: pagamento,
  resposta, e-mail — e, se o gateway oscilar, espera o retry voltar da fila
  de espera (até 45 s, dentro do `maxDuration` da rota);
- **a página do pedido**, enquanto está "processando", empurra a fila a cada
  atualização — se o dreno do checkout morrer no meio, ela termina;
- **o painel de orquestração** reconcilia e drena quando é aberto;
- **o agendador** (`/api/cron/fila`, protegido por `CRON_SECRET`) é a rede
  de segurança para o que nenhum request empurrou: o GitHub Actions chama de
  hora em hora (passo 4) e a Vercel uma vez por dia (`vercel.json`), caso o
  agendador do GitHub pare.

O desenho não muda: o pedido continua nascendo com a mensagem na mesma
transação (outbox), pagamentos continua falando por mensagem (fila
`payments`), a política de retry e a DLQ são as mesmas, e vários drenos ao
mesmo tempo são seguros (o broker entrega cada mensagem a um consumidor só, o
relay usa `SKIP LOCKED` e a saga tem lease). Muda só **quem** consome —
`src/composition/worker.ts` monta os mesmos handlers para os dois executores. Com
tráfego de verdade, o caminho é subir o `docker/Dockerfile.worker` num container e
desligar a flag.

## 1. Neon — banco

1. Novo projeto (plano **Free**), Postgres 18, região
   **AWS US East 1 (N. Virginia)**.
2. Em **Connect**, copie as duas strings de conexão:
   - **pooled** (host com `-pooler`, PgBouncer em modo transação) — Vercel,
     onde cada instância da função abre o próprio pool. O app não usa nada
     que dependa de sessão (advisory lock, `LISTEN`, `SET`), então o modo
     transação serve;
   - **direta** (host sem `-pooler`) — migrations, seed e operação, da sua
     máquina. É a do **dono** do banco (`neondb_owner`) e nunca vai para a
     Vercel.

   Nas duas, troque `sslmode=require` por `sslmode=verify-full`: é o que o
   `pg` já faz hoje (verifica o certificado), e o `require` vai enfraquecer
   numa versão futura do driver — ele avisa isso no log.
3. Crie o **banco de pagamentos**, no mesmo projeto (pagamentos tem banco
   próprio; no Neon, outro database é grátis):

   ```bash
   neon databases create --name dystopia_payments --project-id <projeto>
   ```

   A string direta dele é a mesma do banco da loja com `/dystopia_payments`
   no lugar do nome do banco (`neon connection-string --database-name
   dystopia_payments --pooled false`).
4. Migre e popule uma vez, pelas strings **diretas** (a senha de admin fica só
   com você):

   ```bash
   export DATABASE_URL='<string direta do Neon>'
   export PAYMENTS_DATABASE_URL='<string direta do banco dystopia_payments>'
   npm run db:migrate          # aplica drizzle/ na loja e drizzle-payments/ em pagamentos
   SEED_ALLOW_REMOTE=1 SEED_ADMIN_PASSWORD="$(openssl rand -base64 24)" npm run db:seed
   ```

   Guarde a senha gerada num gerenciador antes — o seed não a imprime. Daí em
   diante, migration nova é aplicada pelo portão de deploy (passo 5), antes
   de cada deploy.
5. Crie o **usuário do app** — o que a Vercel usa. Ele só lê e grava linha:
   não apaga nem cria tabela, não lê o histórico de migrations
   (`src/db/app-role.ts`, provado em `tests/integration/db-app-role.test.ts`).
   Tem que ser por SQL (é o que o script faz): papel criado pelo console do
   Neon entra no `neon_superuser` e ganha bem mais que isso.

   ```bash
   export APP_DB_PASSWORD="$(openssl rand -hex 24)"      # guarde também
   npm run db:app-role                                    # ainda com as strings diretas do dono
   ```

   O script libera os **dois** bancos para o mesmo papel. A `DATABASE_URL`
   do app é a string **pooled** com esse usuário no lugar do dono:
   `postgresql://dystopia_app:<APP_DB_PASSWORD>@<host-pooler>/neondb?sslmode=verify-full`
   (a senha é hexadecimal: entra na URL sem escape, ao contrário de base64,
   que tem `+`, `/` e `=`); a `PAYMENTS_DATABASE_URL` é a mesma com
   `/dystopia_payments` no lugar de `/neondb`. As tabelas das próximas
   migrations já nascem liberadas; rodar de novo com `APP_DB_PASSWORD` troca
   a senha, e **sem** ela só reaplica os GRANTs (banco novo, senha mantida).

## 2. CloudAMQP — RabbitMQ

1. Conta em <https://www.cloudamqp.com>, nova instância no plano **Little
   Lemur** (grátis), região **AWS US-East-1**.
2. Copie a **AMQP URL** (`amqps://…`) da página da instância — é a
   `RABBITMQ_URL`. As exchanges e filas são declaradas pelo próprio app na
   primeira conexão.

## 3. Vercel — app

1. **Add New → Project** → este repositório (framework detectado: Next.js).
2. Variáveis de ambiente (Production):
   - `DATABASE_URL` = a string **pooled** do Neon com o usuário
     `dystopia_app` (passo 1.5) — nunca a do dono
   - `PAYMENTS_DATABASE_URL` = a mesma, com `/dystopia_payments` no lugar do
     nome do banco
   - `RABBITMQ_URL` = a AMQP URL do CloudAMQP
   - `MFA_ENCRYPTION_KEY` = `openssl rand -base64 32` (nova, nunca a do `.env`
     local) — cifra o segredo do autenticador do admin no banco. A sessão não
     tem segredo: o cookie é um token aleatório e o banco guarda o hash dele
   - `PG_POOL_MAX` = `3` (cada instância da função tem o próprio pool)
   - `INLINE_WORKER` = `1` e `CRON_SECRET` = `openssl rand -base64 32`
   - `ALLOW_CHECKOUT_SIMULATION` = `1` — liga o **modo demonstração** no
     checkout (ver abaixo)
   - Opcionais (sem elas, cartão e e-mail são simulados):
     - `SITE_URL` — só com domínio próprio. Sem ela, os links absolutos
       (canonical, sitemap, e-mails) usam o domínio de produção que a Vercel
       informa (`VERCEL_PROJECT_PRODUCTION_URL`).
     - `STRIPE_PUBLISHABLE_KEY` + `STRIPE_SECRET_KEY` — chaves de **teste**
       (`pk_test_…`/`sk_test_…`). Com o worker embutido, pagamentos roda no
       mesmo runtime do app, então a secreta vai para Vercel também — por isso
       só chave de teste é aceita.
     - `RESEND_API_KEY` + `EMAIL_REDIRECT_TO` = **o e-mail da sua conta no
       Resend** (modo sandbox: sem domínio próprio, o Resend só entrega para
       ele).
     - `CHAT_API_KEY` — chave da Groq (console.groq.com → API Keys, plano
       grátis sem cartão) para ligar o assistente. Sem ela, o botão não aparece.
       `CHAT_API_URL`/`CHAT_MODEL` trocam o provedor/modelo.
       `ASSISTANT_DAILY_BUDGET` (padrão `200`) é o **teto do site**: quantas
       mensagens o site inteiro manda ao provedor em 24 h, contadas no
       Postgres. Ele é o que segura a conta do provedor quando o limite por
       IP (20 a cada 10 min e `ASSISTANT_LIMIT_PER_DAY`, padrão 40 por dia)
       não basta: muitos visitantes, ou um robô com muitos IPs. Passou do
       teto, o assistente responde que volta mais tarde **sem chamar o
       provedor**, e o painel mostra um alerta crítico, que vira e-mail
       pelo cron (passo 4). Cada mensagem custa no máximo 5 chamadas ao
       modelo, com até 1.200 tokens de saída cada: com chave paga, ajuste o
       teto pelo preço do modelo. Visita de verdade batendo no teto: suba o
       valor e faça Redeploy.
     - `SERVICE_ALERT_TO` — quem recebe o aviso de cada pedido de orçamento
       (gravado na mesma transação do pedido e entregue pela fila
       `notifications`).
     - `OPS_ALERT_TO` — quem recebe o e-mail de **alerta crítico** da
       operação (passo 4). Sem ela, vai para o `SERVICE_ALERT_TO`; sem
       nenhuma das duas, o alerta fica só no painel.
     - **Fotos pelo painel** (galeria do produto): aba *Storage* do projeto →
       *Create* → **Blob**, acesso **público**, ligado ao projeto em
       Production. A Vercel cria `BLOB_READ_WRITE_TOKEN` sozinha; Redeploy.
       Grátis no Hobby até 1 GB, 2 mil envios e 10 GB de tráfego por mês — e
       passando disso o Blob bloqueia, não cobra. Sem o store, o painel avisa
       que o armazenamento não está configurado (o resto funciona).
3. Deploy. O `vercel.json` fixa as funções em `iad1` e registra o cron.
4. Com o repositório conectado (Settings → Git, ou `vercel git connect`), a
   Vercel enxerga os commits mas **não publica sozinha**
   (`"git": { "deploymentEnabled": false }` no `vercel.json`): quem publica a
   `main` é o portão de deploy (passo 5), depois da CI verde e das
   migrations. As outras branches também não geram deploy: as variáveis
   existem só em Production, então uma prévia falharia no build — e a branch
   já é verificada pelo CI.
5. **Analytics**: aba *Analytics* do projeto → *Enable* (grátis no Hobby). O
   script já está no layout e só carrega na Vercel.
6. **Primeiro acesso ao painel**: entre como admin. Sem autenticador, a loja
   manda para `/conta/seguranca`: escaneie o QR com o app (Google
   Authenticator, Authy, 1Password…), digite o código e **guarde os 10
   códigos de recuperação** fora do celular. Daí em diante o login do admin
   pede senha + código. Perdeu o celular: [`docs/RECUPERACAO.md`](RECUPERACAO.md).

Nunca reaproveite o `.env` local nem a senha `dystopia_dev_pw` do compose.

**Modo demonstração.** Com `ALLOW_CHECKOUT_SIMULATION=1`, o checkout mostra um
seletor para o visitante escolher o que o gateway responde — aprovar, recusar,
instável ou fora do ar — e ver a saga compensar ou tentar de novo. É seguro
porque nada é cobrado de verdade: o simulado não cobra, e o Stripe só aceita
chave de teste. A falha é injetada antes do provedor. No dia em que houver
cobrança real (chave de produção), a flag sai: cliente não pode escolher o
resultado da própria cobrança. Os modos "instável" e "fora do ar" dependem de
alguém consumir a fila (o retry volta por ela): o worker de pé ou, na demo, o
embutido.

## 4. Agendador da fila e alerta por e-mail (GitHub Actions)

O cron da Vercel no plano Hobby roda **uma vez por dia**. Sem worker de pé, um
retry que volta da fila de espera depois do fim do request (ou o que um
executor deixou no meio) podia esperar até 24 h. O workflow
`.github/workflows/cron-fila.yml` chama `GET /api/cron/fila` **de hora em
hora** (no minuto 23: a virada da hora é quando o GitHub mais atrasa e às
vezes descarta execução agendada) com o mesmo `CRON_SECRET` da Vercel. O cron
diário da Vercel continua, como reserva.

**Configurar** (GitHub → *Settings → Secrets and variables → Actions*):

| Onde | Nome | Valor |
|---|---|---|
| Secrets | `CRON_SECRET` | **o mesmo** valor da variável da Vercel |
| Variables (opcional) | `PRODUCTION_URL` | só com domínio próprio; o padrão é `https://dystopia-fv.vercel.app` |

Não tem o valor guardado? Gere outro (`openssl rand -base64 32`), troque na
Vercel (Redeploy) e grave o mesmo no GitHub. Sem o secret, o job avisa e sai
verde. Segredo diferente do da Vercel: o job falha com a mensagem dizendo
isso. Para testar na hora: *Actions → Cron da fila → Run workflow*; o resumo
do job mostra o que a fila fez e os alertas.

**Por que de hora em hora (e não a cada 30 min): a conta do Neon.** O plano
Free dá **100 horas de computação (CU-h) por projeto por mês**; o banco
roda com 0,25 CU e dorme depois de **5 min** sem uso (fixo no Free). Cada
chamada com o banco dormindo custa, no pior caso, ~1 min de trabalho + 5 min
até dormir de novo = 6 min × 0,25 CU = **0,025 CU-h**:

| Intervalo | Chamadas/mês | Pior caso | Da cota |
|---|---|---|---|
| 60 min (escolhido) | 720 | 18 CU-h | 18% |
| 30 min | 1.440 | 36 CU-h | 36% |
| banco sempre acordado (referência: worker de pé) | — | ~182 CU-h | estoura no 16º dia |

"Pior caso" porque visita que acorda o banco na mesma janela divide o custo.
Acabou a cota, o Neon **suspende o banco até o mês virar** — o site para. Sem
ver daqui o consumo atual, fica o intervalo que deixa mais de 80 CU-h para o
tráfego de verdade. Se *Neon → Usage* mostrar folga (abaixo de ~40 CU-h no
mês), trocar para `"23,53 * * * *"` (30 min) custa no máximo +18 CU-h. O
GitHub Actions não cobra (repositório público).

**O GitHub desliga o agendamento** de repositório público sem atividade por
**60 dias**. Aí só sobra o cron diário da Vercel. Repositório que recebe
commits não chega lá; se chegar (o workflow aparece como *disabled* em
*Actions*), religue em *Actions → Cron da fila → Enable workflow* (ou
`gh workflow enable cron-fila.yml`).

**Alerta por e-mail.** A mesma chamada confere os alertas do painel de
orquestração (`src/lib/observability.ts`). Os **críticos** — saga parada
depois do pagamento, compensação que falhou, passo remoto sem resposta,
mensagem na DLQ, RabbitMQ ou banco de outbox fora, assistente no teto do
dia — viram um e-mail para `OPS_ALERT_TO` (ou `SERVICE_ALERT_TO`), pela
outbox, como os outros e-mails.
**No máximo um por tipo de alerta por dia** (dia de Brasília): a chave de
deduplicação da notificação leva o tipo e o dia, então rodar de hora em
hora, ou duas chamadas juntas, não repete. Enquanto o problema continuar, o
aviso volta no dia seguinte (saga parada lembra por até 7 dias). Os avisos
(outbox atrasada, saga sem progresso) ficam só no painel: a reconciliação
costuma resolver. Sem `RESEND_API_KEY` a entrega é simulada (aparece só na
lista de notificações do painel); no modo sandbox vai para o
`EMAIL_REDIRECT_TO`. Limite: o e-mail passa pelo RabbitMQ, então o alerta de
**broker fora** só sai quando ele volta (com a hora em que foi detectado);
na hora, ele aparece no resumo do job do GitHub e no painel.

## 5. Portão de deploy (CI verde → migrations → Vercel)

A Vercel não publica mais a `main` no push. Quem publica é o workflow
`.github/workflows/deploy.yml`, quando a CI de um push na `main` termina
verde (testes, build e e2e):

1. confere que o commit testado ainda é o último da `main` — se não for, sai
   sem fazer nada, e o deploy fica com o commit mais novo, depois da CI dele;
2. roda `npm run db:migrate` nos dois bancos, com as strings diretas do dono;
3. chama o **Deploy Hook** da Vercel, que publica a `main`.

Nada chega à produção sem CI verde, e a migration roda sempre antes do código
que depende dela, sem ninguém precisar lembrar. Tudo acontece no Environment
`producao` do GitHub, o único lugar com os secrets.

### Configurar — antes de mesclar o PR que trouxe isto

A ordem importa. Mesclado sem esta configuração, **a produção para de
atualizar**: o site segue no ar com o último deploy, e o workflow *Deploy*
falha dizendo o que falta.

1. **Vercel → Deploy Hook.** Projeto → *Settings → Git → Deploy Hooks*: nome
   `github-actions`, branch `main` → *Create Hook*. Copie a URL
   (`https://api.vercel.com/v1/integrations/deploy/prj_…/…`). Ela é um
   segredo: quem tem a URL dispara deploy.
2. **Confira que o hook funciona com o deploy automático desligado.** A
   documentação da Vercel não diz isso com todas as letras (só avisa que o
   antigo `github.enabled = false` bloqueava os hooks). Dá para testar sem
   tocar na produção: crie um segundo hook apontando para a **branch do PR**
   (o `vercel.json` dela já tem `deploymentEnabled: false`) e chame
   `curl -X POST '<url do hook de teste>'`. Apareceu um deployment novo
   (Preview) em *Deployments*, mesmo que o build falhe por falta das
   variáveis (que só existem em Production)? Então o hook passa. Apague o
   hook de teste e esse deployment. **Não apareceu nada:** não mescle o
   commit do portão (é o último do PR e sai sozinho, sem levar os outros).
3. **GitHub → Environment.** *Settings → Environments → New environment* →
   `producao`:
   - *Deployment branches and tags* → *Selected branches and tags* → `main`.
     Só workflow rodando na `main` lê estes secrets;
   - opcional: *Required reviewers* → você. Cada deploy passa a esperar um
     clique em *Review deployments*; sem isso, é automático;
   - *Environment secrets*:

     | Secret | Valor |
     |---|---|
     | `NEON_OWNER_URL` | string **direta** do dono, banco da loja (passo 1.2: sem `-pooler`, com `sslmode=verify-full`) |
     | `NEON_OWNER_PAYMENTS_URL` | a mesma, com `/dystopia_payments` no lugar do nome do banco |
     | `VERCEL_DEPLOY_HOOK_URL` | a URL do item 1 |

4. **Mescle.** O merge não publica sozinho: a CI da `main` roda (uns 20 a 30
   min, com o e2e) e, verde, dispara o *Deploy*. Confira em *Actions →
   Deploy* (o resumo do job diz o commit e o job da Vercel) e na Vercel (um
   deployment novo de Production).
5. O *Deploy* falhou por falta de secret ou hook errado? Corrija e clique em
   *Re-run jobs* naquela execução.

### No dia a dia

- **Publicar** = merge na `main`. Para publicar de novo o mesmo commit:
  *Re-run jobs* na última execução do *Deploy* (roda a migration de novo, o
  que não faz nada se não há migration nova). *Redeploy* na Vercel também
  funciona, mas não passa pela migration.
- **Migration nova:** gere (`npm run db:generate`) e faça commit junto com o
  código; o portão aplica antes do deploy. Ela é aditiva (cobrado em
  `tests/unit/migration-safety.test.ts`), então o código que está no ar
  segue funcionando entre a migration e o fim do build. Migration que falha
  não pede deploy: a produção fica no anterior.
- **Dois merges seguidos:** um deploy de cada vez; o do commit mais antigo vê
  que a `main` andou e sai, e o mais novo publica os dois.
- **Limite:** o Deploy Hook publica o último commit da `main`, não um commit
  escolhido. O workflow confere de novo logo antes de chamar, mas sobra uma
  janela de segundos (um merge entre a conferência e a Vercel buscar a
  `main`) em que o código novo sobe antes da migration dele; o deploy dele
  chega minutos depois e corrige. Fechar de vez pediria a CLI da Vercel com
  token (deploy de um commit exato), um segredo com poder sobre o projeto
  inteiro.
- **Segurança:** a string do dono passa a morar também no GitHub — só no
  Environment `producao`, só para a `main`. Workflow novo que use esse
  Environment aparece no diff do PR; a aprovação manual é a trava a mais.
  Trocar a senha do dono ou o hook: [`RECUPERACAO.md`](RECUPERACAO.md) › 4.
- **Voltar ao modelo antigo:** reverta o commit do portão. O `vercel.json`
  volta a publicar a `main` no push, e a migration volta a ser manual.

## Fora da Vercel

A stack do `docker-compose.yml` (`--profile app`) é o ponto de partida para
hospedar em servidor próprio: app, worker e pagamentos em containers, com um
**Caddy na frente** (`docker/Caddyfile`). O proxy existe por segurança: ele
sobrescreve `X-Real-IP`/`X-Forwarded-For` com o IP real da conexão, e o app só
confia nesses headers com `TRUST_PROXY_HEADERS=1`. Sem proxy, o cliente forja
o IP e o limite de tentativas do login deixa de valer.

Antes de usar em produção: troque as senhas, o `APP_DB_PASSWORD` e a
`MFA_ENCRYPTION_KEY` (os do compose são de desenvolvimento), remova os
`*_LIMIT_*` (o compose aumenta todos para os testes) e desligue
`ALLOW_CHECKOUT_SIMULATION` se houver cobrança real.

## Migração: pagamentos para o banco próprio (feita)

O deploy da demo nasceu com os pagamentos no banco da loja. Em 2026-10-31 eles
passaram para o banco próprio, antes do merge do PR que separou os bancos e
pelas strings **diretas** do dono: banco `dystopia_payments` criado (passo
1.3), `npm run db:migrate` nos dois bancos, `npm run db:app-role` sem
`APP_DB_PASSWORD` (libera o banco novo sem trocar a senha que a Vercel usa),
cópia única dos pagamentos da tabela antiga para o banco novo e
`PAYMENTS_DATABASE_URL` na Vercel. Com as contagens conferidas, a migration
`0015` apagou a tabela antiga (`payments` no banco da loja), e o script da
cópia saiu junto.

Deploy novo não passa por isso: `npm run db:migrate` já cria os dois bancos no
formato atual.
