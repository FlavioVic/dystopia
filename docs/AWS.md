# Ambiente AWS (Pulumi)

- **O que é:** a mesma loja, rodando numa segunda nuvem. A produção é a Vercel.
- **Por que existe:** a Vercel esconde a infraestrutura. Aqui ela está toda em
  código ([Pulumi](https://www.pulumi.com/), TypeScript, pasta `infra/`).
- **Quanto custa:** ~US$ 0,09 por hora ligado (estimativa). Não é cobrado: usa
  os créditos da conta. Fica desligado e sobe só para mostrar.
- **Como ver funcionando:** em [dystopia-fv.vercel.app/aws](https://dystopia-fv.vercel.app/aws)
  ou na seção "Prova", logo abaixo. Para ligar, o dono roda o workflow **AWS**
  no GitHub Actions.
- **Desliga sozinho** de madrugada, para ninguém esquecer ligado.

## Prova

Subiu pela primeira vez em 31/12/2026, e o ciclo inteiro está nos runs públicos.
A página [`/aws`](https://dystopia-fv.vercel.app/aws) do site mostra se ele está
no ar agora e, se estiver, dá o endereço.

| O quê | Valor |
|---|---|
| Subir do zero | [run 53039777822](https://github.com/FlavioVic/dystopia/actions/runs/53039777822): mais de 50 recursos, versão conferida e duas compras pelo endereço público, uma aprovada e uma recusada |
| Derrubar | [run 53043119822](https://github.com/FlavioVic/dystopia/actions/runs/53043119822): tudo apagado, nenhum recurso de sobra |
| Subir de novo | [run 53046668901](https://github.com/FlavioVic/dystopia/actions/runs/53046668901): o mesmo ambiente, com os dados de antes e as duas compras de novo |
| Tempo do Pulumi | 16 min para subir (nas duas vezes) e 16 min para derrubar, quase tudo esperando o CloudFront |
| Endereço e vídeos da última subida | [release `aws`](https://github.com/FlavioVic/dystopia/releases/tag/aws), publicado pelo próprio workflow |
| Custo | ~US$ 0,09/h, estimado pela tabela de preços (conta [abaixo](#o-que-gasta-dos-créditos)) |

Os três serviços no ECS:

![ECS: 3 serviços ativos e 3 tarefas em execução](screenshots/aws-containers.webp)

O painel do CloudWatch durante a primeira compra de teste:

![CloudWatch: requisições, nenhum erro 5xx e tempo de resposta](../public/aws/painel.webp)

## Arquitetura

```mermaid
flowchart TB
  navegador([Navegador]) -->|HTTPS| cdn["CloudFront<br/>guarda JS e CSS em cache"]
  cdn -->|"VPC origin: rede privada da AWS"| lb

  subgraph vpc["VPC (rede própria na AWS)"]
    subgraph privada["Sub-redes privadas, sem rota para a internet"]
      lb["Load balancer interno"]
    end
    subgraph publica["Sub-redes públicas, só saída"]
      web["web<br/>a loja"]
      worker["worker<br/>pedidos e e-mails"]
      payments["payments<br/>só pagamentos"]
    end
    lb --> web
  end

  web & worker & payments -->|TLS| neon[("Neon<br/>Postgres, projeto próprio")]
  web & worker & payments -->|TLS| fila[["CloudAMQP<br/>RabbitMQ, filas dystopia_aws"]]
```

Os três processos rodam no ECS Fargate (containers sem servidor para
administrar). O banco e a fila ficam fora da AWS, nos planos gratuitos do Neon
e do CloudAMQP. São dois programas Pulumi:

| | `infra/bootstrap` (a **base**) | `infra/app` (o **ambiente**) |
|---|---|---|
| O quê | acesso do GitHub (OIDC), registros de imagem (ECR), segredos gerados, tópico de e-mail dos alarmes, alerta de gasto | rede, load balancer, CloudFront, 3 serviços, migração, alarmes e painel |
| Quem roda | você, no CloudShell: uma vez, e de novo quando `infra/bootstrap` mudar | o workflow **AWS** |
| Gasta por hora? | não | sim, enquanto estiver de pé |
| Ao derrubar | fica | sai inteiro |

## O que gasta dos créditos

Estimativa em us-east-2, com o ambiente **de pé**:

| Peça | Por hora |
|---|---|
| web (Fargate, 0,5 vCPU / 1 GB, ARM) | ~US$ 0,02 |
| worker + payments (Fargate, 0,25 vCPU / 0,5 GB cada, ARM) | ~US$ 0,02 |
| load balancer (interno: sem IP público) | ~US$ 0,03 |
| IPv4 públicos (as 3 tarefas) | ~US$ 0,015 |
| **Total** | **~US$ 0,085/h** (3 horas ≈ US$ 0,26; ligado direto, ≈ US$ 62/mês) |

CloudFront, logs (7 dias), Parameter Store, 5 alarmes, 1 métrica própria,
1 painel e os e-mails dos alarmes cabem na camada grátis. O ECR gasta centavos
por mês com as imagens guardadas.

A conta fica no **plano Free** da AWS: US$ 100 em créditos, mais até US$ 100 por
atividades, por 6 meses ou até acabarem. Um **alerta de gasto** por e-mail
(padrão: US$ 20/mês, avisa em 50% e 100%) olha o custo **antes** dos créditos;
depois deles, o valor seria sempre zero e o alerta nunca tocaria.

### Limites

- **Fila dividida com a produção.** É a **mesma instância** do CloudAMQP, com o
  mesmo usuário. O prefixo `dystopia_aws` separa os nomes das filas, e uma loja
  não pega mensagem da outra. Mas ele não isola: se a instância cair, as duas
  param; os [limites do plano](https://cloudamqp.com/pricing) (20 conexões e
  1 milhão de mensagens por mês) são somados; e quem tiver a URL deste ambiente
  alcança também as filas da produção. Separar de verdade pede outra instância.
- **Banco:** o Neon gratuito dá 100 horas de compute por mês, uns 16 dias com os
  workers sempre ligados. Acabou, só este ambiente para: a produção está em
  outro projeto.
- **Fotos enviadas pelo painel** ficam no disco da tarefa e somem no próximo
  deploy. As do catálogo vêm na imagem.
- **Sem domínio próprio:** o endereço é sorteado pela AWS e muda a cada subida (o
  link fixo é a página `/aws`). O certificado é o padrão do `*.cloudfront.net`, que
  ainda aceita TLS 1.0/1.1. Do CloudFront ao load balancer o tráfego é HTTP, por
  dentro da rede da AWS.
- **Uma tarefa de cada:** se ela cair, a loja fica fora até o ECS subir outra.
- **A conta fecha** quando o plano Free termina, e o ambiente some com ela.

## Montar uma vez (o que só você faz)

### 1. Conta da AWS no plano Free

Crie em <https://aws.amazon.com/free>. Só ganha os créditos quem nunca teve
conta. O cadastro novo (outubro de 2026) escolhe **uma** região pelo endereço;
para o Brasil é `us-east-2` (Ohio), e por isso o projeto roda lá. As
[regras do plano](https://docs.aws.amazon.com/accounts/latest/reference/scps-and-rcps-for-projects.html)
deixam usar tudo o que está aqui. Em outra região, troque `us-east-2` em
`infra/*/Pulumi.yaml` e em `.github/workflows/aws.yml`.

### 2. Pulumi (guarda o estado da infraestrutura)

Crie a conta gratuita em <https://app.pulumi.com> e gere um token em **Personal
access tokens**. Ele vai no passo 4 e no GitHub (passo 5).

**O token vence** (o atual, em 30/01/2027). Daí em diante subir, derrubar **e o
desligamento da noite** param com erro até você trocar o secret: ambiente ligado
continua gastando. Troque antes da data.

### 3. Banco: projeto Neon próprio

Nunca o da produção: os workers das duas nuvens disputariam as mesmas
mensagens, e "popular" apaga os dados.

```bash
neon projects create --name dystopia-aws --region-id aws-us-east-2
neon connection-string --project-id <id-do-projeto-novo> --database-name neondb --pooled false
```

Guarde a string (é a do **dono**) com `sslmode=verify-full` no lugar de
`sslmode=require`, como no [`DEPLOY.md`](DEPLOY.md). O banco de pagamentos e o
usuário `dystopia_app` são criados pela migração no primeiro "subir".

### 4. A base (`infra/bootstrap`)

No console da AWS, abra o **CloudShell** (o terminal no rodapé). Ele já está
logado na conta, então **nenhuma chave de acesso é criada**:

```bash
git clone --depth 1 https://github.com/FlavioVic/dystopia /tmp/dystopia
bash /tmp/dystopia/infra/bootstrap/cloudshell.sh
```

O script pede o token do Pulumi e um e-mail para os avisos, mostra o que vai
criar e espera você confirmar. No fim, imprime o `AWS_ROLE_ARN` do passo 5.
Depois, abra o e-mail da AWS e **confirme a inscrição**: sem isso, os alarmes
disparam e não chegam.

**Rode de novo quando `infra/bootstrap` mudar**, antes do próximo "subir": o
workflow não atualiza a base. O script recupera do Pulumi o e-mail da última vez
e só pergunta de novo se não achar.

### 5. GitHub (Settings → Secrets and variables → Actions)

| Onde | Nome | Valor |
|---|---|---|
| Variables | `AWS_ROLE_ARN` | a saída `deployRoleArn` do passo 4 |
| Secrets | `PULUMI_ACCESS_TOKEN` | o token do passo 2 |
| Secrets | `AWS_NEON_OWNER_URL` | a string do passo 3 |
| Secrets | `AWS_RABBITMQ_URL` | a URL do CloudAMQP (a mesma da produção) |

As chaves de teste do Stripe são as mesmas da CI. Antes de subir, o workflow
confere os três secrets. A trava principal: o banco daqui fica em `us-east-2` e o da
produção em `us-east-1`; string de outra região é **recusada**. Ela olha só a
região, não o nome do projeto.

### 6. Primeiro "subir"

Actions → **AWS** → Run workflow → `subir`, com **popular** marcado.

- **Admin:** `admin@dystopia.dev`. A senha sai com `pulumi stack output seedAdminPassword --stack aws --show-secrets`,
  em `infra/bootstrap`. No primeiro login o painel pede o autenticador (MFA).
- **Cliente demo:** `cliente@dystopia.dev` / `cliente123`.

## Dia a dia

Tudo em Actions → **AWS** → Run workflow.

- **Subir:** `subir`, sem popular (popular **apaga** os dados). O workflow:
  1. confere os segredos e monta as imagens;
  2. roda a migração e só então sobe os serviços; se ela falhar, para ali;
  3. confere se a versão no ar é a pedida e se o catálogo abre;
  4. compra pelo endereço público, com um navegador: uma compra aprovada e uma
     recusada;
  5. publica o endereço e os vídeos no release `aws`, de onde a página `/aws` lê.

  Conte uns 25 minutos, quase tudo esperando o CloudFront.
- **Derrubar:** `derrubar`. Some tudo o que gasta por hora; ficam a base, as
  imagens e o banco. Toda madrugada isso roda sozinho, com uma tentativa
  por hora de 00:17 a 08:17 de Brasília, porque o GitHub atrasa e pula horários.
  Ele também desliga agendamentos de repositório público parado há 60 dias.
- **Voltar de versão:** `subir`, com o commit completo (40 caracteres) no campo
  `versao`. Usa a imagem que já está no ECR, que guarda as 3 últimas. Passo a
  passo em [`RECUPERACAO.md`](RECUPERACAO.md#8-ambiente-aws).
- **Acompanhar:** CloudWatch → Dashboards → `dystopia-aws` (acessos, erros,
  tempo de resposta, CPU e memória) e Log groups → `/dystopia/aws`.
- **Alarmes:** são 5, por e-mail, quando disparam. O que fazer com cada um:
  [`RECUPERACAO.md`](RECUPERACAO.md#8-ambiente-aws).

### Job cancelado

Job cortado no meio (botão *Cancel* ou o teto de 110 minutos) deixa a stack
travada. Como soltar: [`RECUPERACAO.md`](RECUPERACAO.md#8-ambiente-aws).

## Decisões

| Escolha | Por quê | O que ficou de fora |
|---|---|---|
| ECS Fargate, ARM | Containers sem servidor para manter, com os Dockerfiles do docker-compose. ARM é ~20% mais barato que x86. | EC2 com docker compose: mais barato, mas é um servidor para cuidar. EKS: cobra o control plane. |
| Workers em Fargate normal | O Spot (sobra de capacidade, mais barata) economizaria pouco mais de 1 centavo de dólar por hora e pode cair no meio da demonstração. | Fargate Spot ([decisão 25](DECISOES.md#25-aws-sem-fargate-spot)) |
| Health check em `/api/health`, sem banco | Se o banco cair, trocar a tarefa web não resolve. | Checar uma página que lê o banco ([decisão 26](DECISOES.md#26-health-check-sem-banco)) |
| Banco e fila fora da AWS | Já existem e são gratuitos. | RDS + Amazon MQ. Por algumas horas, o banco pequeno pesa pouco; o caro é o broker: o menor recomendado para produção custa [~US$ 0,27/h por máquina](https://aws.amazon.com/amazon-mq/pricing/), três vezes este ambiente inteiro. Ligados direto, consumiriam os créditos. |
| Tarefas em sub-rede pública, sem NAT | Elas precisam **sair** para Neon, CloudAMQP, Stripe e ECR. O IP público serve só para isso: nenhuma aceita conexão de fora. | Sub-rede privada + NAT gateway (~US$ 33/mês), o padrão quando há orçamento. |
| CloudFront + load balancer **interno** | HTTPS sem domínio próprio. O load balancer não tem endereço na internet: ninguém forja o IP do cliente, e senha não passa em claro por fora da AWS. | Load balancer público liberado para os IPs do CloudFront. |
| Migração dentro do `pulumi up` | Código novo nunca sobe antes do schema dele. | Passo separado no workflow, fácil de rodar fora de ordem. |
| Segredos no Parameter Store, gerados na base | Gratuito, e sobrevivem ao "derrubar", como o banco. | Secrets Manager: cobra por segredo. |
| Variável `AMBIENTE` no workflow | O Pulumi lê `PULUMI_STACK` por conta própria; com esse nome, o `pulumi config set` não acha a stack da organização. | `PULUMI_STACK`: fez uma tentativa de "subir" falhar. |

## Segurança

- **Uma entrada só.** O CloudFront chega ao load balancer por
  [VPC origin](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/private-content-vpc-origins.html),
  e só o security group dele entra.
- **Nenhuma chave da AWS no GitHub.** O workflow troca um token do GitHub (OIDC)
  por uma sessão curta: 2 horas para subir ou derrubar, porque o CloudFront
  demora. Só a `main` deste repositório consegue, conferida pelos
  [ids imutáveis](https://github.blog/changelog/2026-04-23-immutable-subject-claims-for-github-actions-oidc-tokens/)
  do dono e do repo: recriar um repo com o mesmo nome não herda o acesso.
- **Permissão mínima, com teto.** O deploy só mexe nos serviços do ambiente. Toda
  role que ele cria carrega um
  [limite](https://docs.aws.amazon.com/IAM/latest/UserGuide/access_policies_boundaries.html)
  (puxar imagem, escrever log, ler `/dystopia/*`), e ele não altera a si mesmo
  nem o limite. Quem tomar o workflow não vira administrador da conta.
- **Containers** sem root e sem permissão na AWS; pagamentos sem o banco da
  loja; app no banco como `dystopia_app`, que só lê e grava linha.
- **Segredos** cifrados, lidos na hora de subir a tarefa. Não aparecem na
  definição dela nem no repositório.
- **Número da conta:** sai como `***` no log a partir do login na AWS. Antes
  disso ele aparece no endereço da role. Sozinho, não dá acesso a nada.
- **Actions de terceiros** presas pelo hash do commit, porque rodam com a
  credencial da AWS. O Dependabot abre PR com os hashes novos.

## Verificação sem nuvem

`cd infra && npm test` roda os dois programas com mocks, sem tocar na AWS, e
cobra o que está escrito aqui: entrada única, segredos fora do texto, teto de
permissão, custo, alarmes e a trava do banco. Roda na CI de todo PR.

## Próximos passos

- Domínio próprio (uns US$ 10/ano): TLS 1.2+ e HTTPS até o load balancer.
- Instância própria no CloudAMQP, para a fila não depender da produção.
- Aprovação manual no GitHub antes do deploy.
- Fotos do painel no S3 (hoje vão para o disco da tarefa).
- Com orçamento: tarefas em sub-rede privada + NAT, WAF no CloudFront e duas
  tarefas web em duas zonas.
