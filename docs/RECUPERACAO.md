# Plano de recuperação

O que fazer quando algo dá errado em produção, do mais provável ao mais raro.
Cada seção diz **o que se perde**, **quanto tempo leva** e **o comando**.

Produção: Vercel (projeto `dystopia-fv`), Neon (projeto `calm-snow-13721571`,
branch `production`), CloudAMQP (Little Lemur). Comandos que tocam o banco
usam a string **direta** do dono (`neondb_owner`), nunca a do app:

```bash
# WSL sem IPv6: sem estas opções o Node desiste do Neon antes de conectar.
export NODE_OPTIONS="--no-network-family-autoselection --dns-result-order=ipv4first"
# O projeto tem dois bancos (loja e pagamentos): o nome vai sempre explícito,
# senão o CLI recusa com "Multiple databases found".
export DATABASE_URL="$(neon connection-string --project-id calm-snow-13721571 --database-name neondb --pooled false)"
export PAYMENTS_DATABASE_URL="$(neon connection-string --project-id calm-snow-13721571 --database-name dystopia_payments --pooled false)"
```

## Limites honestos (plano grátis)

| | Valor | De onde vem |
|---|---|---|
| Volta no tempo do banco | **6 horas** | `history_retention_seconds = 21600` do projeto Neon (Free) |
| Backup além disso | **semanal**, cifrado, guardado 5 semanas (seção 7), mais o que você tirar com `pg_dump` | nenhum serviço pago de backup |
| Fila | não guarda nada que o banco não tenha | outbox no Postgres é a fonte da verdade |
| Deploy anterior | qualquer um da lista da Vercel | rollback instantâneo |

Regra que sai disso: **antes de qualquer operação arriscada no banco**
(migration que converte dado, script de manutenção, SQL na mão), tire um dump
dos **dois** bancos. O Neon roda Postgres 18, e o `pg_dump` recusa servidor de
versão maior que a dele: use o cliente 18 ou mais novo.

```bash
pg_dump "$DATABASE_URL" -Fc -f "backup-loja-$(date +%F-%H%M).dump"
pg_dump "$PAYMENTS_DATABASE_URL" -Fc -f "backup-pagamentos-$(date +%F-%H%M).dump"
```

## 1. Deploy quebrou o site

**Perde:** nada. **Leva:** 1 minuto.

1. Vercel → projeto → *Deployments* → o último que funcionava → **Instant
   Rollback** (ou `vercel rollback` na pasta do projeto).
2. Reverta o merge na `main` (`git revert -m 1 <merge>` + PR) — senão o
   próximo deploy publica o problema de novo. O revert passa pelo portão de
   deploy como qualquer merge (CI verde, migrations, Deploy Hook:
   [`DEPLOY.md`](DEPLOY.md) › 5), então leva o tempo da CI; o rollback do
   passo 1 é o que segura o site enquanto isso.

Migration não volta com o rollback. Por isso migration aqui é sempre
**aditiva** (coluna/tabela nova, nunca renomear ou apagar no mesmo deploy):
o código anterior continua funcionando com o schema novo. Apagar coluna é um
segundo deploy, depois que nenhum código usa mais.

A regra é cobrada nos testes (`tests/unit/migration-safety.test.ts`):
migration com `DROP TABLE`, `DROP COLUMN`, `RENAME`, troca de tipo de coluna,
`DELETE` ou `TRUNCATE` só passa com uma linha `-- destrutiva: <motivo>` no
próprio arquivo, escrita depois do `npm run db:generate` e antes do commit.
As anteriores à regra, já aplicadas, estão listadas no teste e não se editam.
E a CI falha se o schema do código mudou sem a migration correspondente.
O schema só muda por migration: não existe `db:push` (aplicaria o schema
direto no banco, por fora do histórico).

## 2. Dado apagado ou estragado (há menos de 6 horas)

**Perde:** o que entrou depois do instante escolhido. **Leva:** minutos.

Primeiro olhe sem mexer em produção — um branch no ponto antes do estrago:

```bash
# Sem nome de branch no --parent, o instante é do branch padrão (production).
neon branches create --project-id calm-snow-13721571 \
  --name recuperacao --parent 2026-10-29T12:00:00Z
# O branch traz os dois bancos; peça a string de cada um.
neon connection-string recuperacao --project-id calm-snow-13721571 --database-name neondb --pooled false
neon connection-string recuperacao --project-id calm-snow-13721571 --database-name dystopia_payments --pooled false
```

Daí, duas saídas:

- **Estrago pequeno** (umas linhas): copie do branch `recuperacao` para
  produção só o que falta (`pg_dump --data-only -t <tabela>` do branch,
  `psql` em produção) e apague o branch.
- **Estrago grande**: volte o branch inteiro, guardando o estado atual com
  outro nome (dá para desfazer):

  ```bash
  neon branches restore production '^self@2026-10-29T12:00:00Z' \
    --project-id calm-snow-13721571 --preserve-under-name production-antes-do-restore
  ```

  Depois: `npm run reconcile` (com as URLs do dono, do topo) para as sagas
  que estavam no meio voltarem a andar, e confira `/admin/orquestracao`.

Mais de 6 horas: só com o último backup (seção 7) ou `pg_dump` seu —
`pg_restore` num branch novo e copie o que precisar.

## 3. Fila: mensagens perdidas ou CloudAMQP fora/apagado

**Perde:** nada que importe. **Leva:** 5 minutos (instância nova).

Toda mensagem nasce na tabela `outbox`, na mesma transação do pedido; o
RabbitMQ só transporta. Se o broker perder mensagens ou a instância sumir:

1. CloudAMQP → instância nova (Little Lemur, US-East-1) → copie a URL.
2. Vercel → `RABBITMQ_URL` → nova URL → Redeploy. Filas e exchanges o app
   declara sozinho.
3. A reconciliação (worker, o agendador de hora em hora em `/api/cron/fila`
   ou o botão em `/admin/orquestracao`) acha toda saga parada há mais de
   1 minuto e grava um avanço novo na outbox. O log de passos impede refazer o que já foi
   feito (estoque não sai duas vezes, cobrança tem chave de idempotência).

## 4. Segredo vazou

Trocar sempre: gerar o novo, pôr na Vercel (*Settings → Environment
Variables*, Production), **Redeploy**, e só então invalidar o antigo.

| Segredo | Como trocar | Efeito colateral |
|---|---|---|
| `DATABASE_URL` e `PAYMENTS_DATABASE_URL` (o mesmo usuário `dystopia_app` nos dois bancos) | `APP_DB_PASSWORD="$(openssl rand -hex 24)" npm run db:app-role` (troca a senha do papel) e monte as **duas** URLs novas — grave as duas antes do Redeploy | com uma só trocada, o banco da outra recusa a senha: o painel mostra o alerta da outbox sem resposta |
| Senha do dono (`neondb_owner`) | Neon Console → *Roles* → *Reset password*, e as duas strings novas nos secrets `NEON_OWNER_URL` e `NEON_OWNER_PAYMENTS_URL` do Environment `producao` (GitHub) | sem atualizar o GitHub, o próximo deploy falha na migration e a produção fica no anterior |
| `VERCEL_DEPLOY_HOOK_URL` (dispara deploy da `main`) | Vercel → *Settings → Git → Deploy Hooks* → apagar o hook e criar outro; URL nova no secret do Environment `producao` | quem tinha a URL só conseguia publicar de novo a própria `main`; com o hook apagado e o secret velho, o deploy falha dizendo isso |
| `MFA_ENCRYPTION_KEY` | chave nova + **refazer o MFA do admin** (seção 5, sem celular) | o autenticador cadastrado para de abrir; o admin cadastra de novo |
| `CRON_SECRET` | `openssl rand -base64 32`, na Vercel **e** no secret `CRON_SECRET` do GitHub | com só um trocado, o agendador do GitHub falha com 401 (o cron diário da Vercel segue) |
| `RABBITMQ_URL` | instância nova no CloudAMQP (seção 3) — o plano grátis leva 5 minutos e não tem o que migrar | nenhum |
| `RESEND_API_KEY`, `CHAT_API_KEY`, chaves do Stripe | painel do provedor → chave nova → apagar a antiga | nenhum |

Senha em hexadecimal porque vai dentro da URL (base64 tem `/`, `+` e `=`).
Monte a URL do zero (`neon connection-string`); **não derive de uma puxada com
`vercel env pull`**: variável marcada como *Sensitive* volta com valor falso,
e a URL derivada aponta para lugar nenhum (foi o incidente de 2026-10-31).

A chave do MFA sozinha não abre nada: precisa também de uma cópia do banco
(o segredo cifrado) e da senha do admin.

**Derrubar logins** (sessão roubada, conta comprometida) — vale na hora,
porque sessão é linha no banco:

```sql
delete from sessions where user_id = (select id from users where email = 'alguem@exemplo.com');
delete from sessions;  -- todo mundo
```

## 5. Admin sem acesso ao autenticador

- **Tem código de recuperação**: entre com ele no lugar dos 6 dígitos →
  `/conta/seguranca` → *Celular novo* → confirme com outro código de
  recuperação → cadastre o app no aparelho novo (códigos novos saem junto).
- **Sem código nenhum**: quem prova que é o dono agora é o acesso ao Neon.
  Com a `DATABASE_URL` do dono:

  ```sql
  begin;
  delete from mfa_recovery_codes where user_id = (select id from users where email = 'admin@dystopia.dev');
  delete from mfa_credentials    where user_id = (select id from users where email = 'admin@dystopia.dev');
  delete from sessions           where user_id = (select id from users where email = 'admin@dystopia.dev');
  commit;
  ```

  Depois: login com a senha → a loja manda para `/conta/seguranca` →
  cadastra o autenticador de novo.

**Código do autenticador trancado** ("Muitas tentativas" na tela do código,
num navegador onde o admin nunca entrou): alguém com a senha está errando o
código de propósito. O navegador onde o admin já entrou com o código segue
liberado, e um código de recuperação entra de qualquer um. Depois de entrar,
troque a senha (seção 6): sem ela, quem ataca não chega mais à tela do código.

## 6. Conta do admin comprometida

1. Derrube as sessões dele (seção 4) e esqueça os aparelhos conhecidos (um
   cookie copiado escolheria o contador do aparelho para chutar a senha nova).
   A troca pelo link de "esqueci minha senha" faz as duas coisas sozinha; pelo
   banco:

   ```sql
   delete from known_devices where user_id = (select id from users where email = 'admin@dystopia.dev');
   ```

2. Senha nova (não há tela de troca de senha; vai pelo banco):

   ```bash
   node -e "console.log(require('bcryptjs').hashSync(process.argv[1], 10))" "$(openssl rand -base64 24)"
   ```

   ```sql
   update users set password_hash = '<hash>' where email = 'admin@dystopia.dev';
   ```

3. Refaça o MFA (seção 5, sem celular) e cadastre num aparelho seu.
4. Olhe o que mudou: pedidos (`/admin/pedidos`), produtos, cupons. Se algo
   foi estragado há menos de 6 horas, seção 2.

## 7. Backup semanal

O workflow `.github/workflows/backup.yml` tira, toda segunda às 03:41
(Brasília), um `pg_dump` de cada banco (loja e pagamentos) com o cliente do
Postgres 18 e guarda como artefato do GitHub por **35 dias**. O repositório é
público, e qualquer pessoa logada baixa artefato de repositório público: o
dump vai do `pg_dump` direto para o [`age`](https://age-encryption.org),
cifrado com a sua chave **pública**, e nunca existe em claro no runner. Só a
sua chave privada abre. Custo: acordar o banco uma vez por semana (~0,1 CU-h
por mês no Neon).

**Configurar, uma vez:**

```bash
age-keygen -o ~/dystopia-backup.key     # imprime "Public key: age1…"
```

1. Guarde o **arquivo** `~/dystopia-backup.key` no gerenciador de senhas (é
   a chave privada; perdeu, os backups viram lixo). Nunca no repositório nem
   no GitHub.
2. GitHub → *Settings → Secrets and variables → Actions → Variables* →
   `BACKUP_AGE_RECIPIENT` = a chave pública `age1…` (variável, não secret: ela
   só cifra).
3. As strings do dono vêm do Environment `producao` (`NEON_OWNER_URL` e
   `NEON_OWNER_PAYMENTS_URL`, ver [`DEPLOY.md`](DEPLOY.md) › 5). Se você
   ligou aprovação manual lá, o backup também espera o clique.
4. Rode uma vez na mão (*Actions → Backup → Run workflow*) e faça o ensaio
   abaixo. Sem a variável ou os secrets, o job avisa e sai verde.

**Restaurar (e ensaiar):** baixe o artefato (*Actions → Backup* → a execução
→ *Artifacts*, ou `gh run download <id> -n backup-<id>`) e decifre:

```bash
age -d -i ~/dystopia-backup.key loja.dump.age > loja.dump
age -d -i ~/dystopia-backup.key pagamentos.dump.age > pagamentos.dump
```

Ensaio sem tocar em produção, num Postgres 18 descartável (o `pg_restore`
tem que ser da mesma versão do dump ou mais nova; o do container é):

```bash
docker run -d --name ensaio -e POSTGRES_PASSWORD=ensaio postgres:18-alpine
sleep 5
docker exec ensaio createdb -U postgres loja
docker exec ensaio createdb -U postgres pagamentos
# --no-owner/--no-acl: os papéis do Neon (neondb_owner, dystopia_app) não existem aqui
docker exec -i ensaio pg_restore -U postgres -d loja --no-owner --no-acl < loja.dump
docker exec -i ensaio pg_restore -U postgres -d pagamentos --no-owner --no-acl < pagamentos.dump
docker exec ensaio psql -U postgres -d loja -c "select count(*) from orders"
docker exec ensaio psql -U postgres -d pagamentos -c "select count(*) from payments"
docker rm -f ensaio && rm loja.dump pagamentos.dump
```

As contagens batem com o painel (`/admin/pedidos`)? O backup serve. Para
voltar de verdade, restaure num **branch novo** do Neon (seção 2), não em
cima da produção, e copie de lá o que faltar.

## 8. Ambiente AWS

O segundo ambiente ([`AWS.md`](AWS.md)). Nada aqui afeta a produção.

**Chegou um alarme por e-mail.** O ponto de partida é o painel `dystopia-aws` e o
log `/dystopia/aws`, os dois no CloudWatch. Todos têm "dystopia-" no começo do
nome:

| Alarme | O que quer dizer | O que olhar e fazer |
|---|---|---|
| `site-fora-do-ar` | nenhuma tarefa web de pé há 3 minutos | ECS → cluster `dystopia` → `web` → *Events*, e o log `web/`. O ECS já tenta subir outra. Começou depois de um "subir"? Volte a versão (abaixo) |
| `site-com-erro` | 5 ou mais respostas de erro (5xx) em 5 minutos | O log `web/`. O health check não olha o banco: confira se o Neon está no ar e com cota. Versão nova? Volte |
| `erro-no-log` | o app registrou um erro | Filtre o log por `{ $.level = "error" }`. Saga parada: `/admin/orquestracao` → *Retomar*. Mensagem na DLQ: corrija a causa e *Reprocessar*, na mesma página |
| `worker-parado` | o worker não dá sinal há 5 minutos | ECS → `worker` → *Events*, e o log `worker/`. Confira Neon e CloudAMQP. Os pedidos ficam em "processando" e andam quando ele voltar |
| `payments-parado` | o mesmo, no processo de pagamentos | ECS → `payments` e o log `payments/`. As cobranças esperam na fila |

Alarme de "derrubar" não existe: eles são apagados antes dos serviços.

**Voltar de versão.** Perde: nada (o banco não volta). Leva: alguns minutos
(estimativa).

1. ECR → `dystopia-web` → copie a tag da versão boa (o commit completo). Ficam
   só as 3 últimas, e precisa ser uma versão que já tenha `/api/health`.
2. Actions → **AWS** → `subir`, com a tag em `versao` e **popular** desmarcado.
3. O workflow confere a versão no ar e refaz as compras de teste. Se der
   "Versão errada no ar", o ECS não conseguiu subir a pedida e desfez sozinho.

O código volta, o schema não: vale a regra da migration aditiva (seção 1).

**Derrubar travou.** O CloudFront demora a soltar a rede. O workflow já espera
5 minutos, apaga o security group que ele deixou e tenta de novo. Ficou vermelho
mesmo assim:

1. Rode `derrubar` outra vez.
2. Se reclamar da VPC: EC2 → *Security Groups* → apague o que começa com
   `CloudFront-VPCOrigins-Service-SG` e rode de novo.
3. Confira que não sobrou serviço no ECS nem load balancer no EC2: são eles que
   gastam por hora.

**Subir, derrubar e o desligamento da noite falham em "Tem algo de pé?".** O
token do Pulumi venceu (o atual, em 30/01/2027). Gere outro em
<https://app.pulumi.com>, troque o secret `PULUMI_ACCESS_TOKEN` no GitHub e rode
`derrubar`: o ambiente pode ter ficado ligado.

**Stack travada** (*the stack is currently locked*). Um job foi cortado no meio e
não soltou a trava. Com **nenhum** job do AWS rodando, num terminal com o Pulumi:

```bash
cd infra/app
pulumi login             # pede o token
pulumi stack select aws
pulumi cancel --yes      # solta a trava
```

Rode de novo a mesma ação. Se ela reclamar de *pending operations*, o Pulumi não
sabe se um recurso chegou a existir: rode `pulumi refresh` na mesma pasta, pelo
CloudShell, que já está logado na AWS.

## Ensaio

Um plano que nunca rodou é palpite. O que já é exercitado sempre:

- **sessão revogada não entra**, **MFA**, **usuário do app sem DDL**:
  `tests/integration/sessions.test.ts`, `mfa.test.ts`, `db-app-role.test.ts`;
- **fila perdida não perde pedido**: `tests/integration/reconcile.test.ts`
  e os testes de DLQ em `queue.test.ts`;
- **banco que derruba conexão não derruba o processo**, ociosa ou no meio de
  uma transação (o Neon faz isso ao suspender a computação; restart, failover
  e rede também): `tests/integration/db-pool.test.ts`, nos dois pools;
- **worker morto no meio não duplica nem perde nada**:
  `tests/integration/chaos-worker.test.ts` (SIGKILL no processo de verdade,
  avanços duplicados, dois workers ao mesmo tempo);
- **worker que some além do lease e volta não aplica nada de novo**:
  `tests/integration/saga-lease.test.ts` (o zumbi fica preso no meio da baixa
  de estoque, outro executor assume com o relógio adiante e o primeiro volta;
  sem o fencing, o pedido baixava o estoque duas vezes);
- **rede caindo entre o worker e o banco ou o broker**:
  `tests/integration/chaos-network.test.ts`, com um proxy TCP no meio
  (`tests/helpers/flaky-proxy.ts`). Corte (restart, failover): o worker fica
  de pé e reconecta. Partição maior que o lease: outro worker assume e, quando
  a rede volta, o isolado não aplica nada de novo.

Para ensaiar a volta no tempo sem risco: crie um branch, apague algo nele e
recupere com a seção 2 apontando para o branch em vez de `production`. O
backup semanal tem o ensaio dele na seção 7 — vale repetir quando trocar de
máquina ou de chave.
