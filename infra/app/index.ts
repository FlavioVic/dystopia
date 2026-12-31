import * as path from "node:path";
import * as aws from "@pulumi/aws";
import * as command from "@pulumi/command";
import * as pulumi from "@pulumi/pulumi";

/**
 * Ambiente AWS do DYSTOPIA — o 2º ambiente (a produção é a Vercel). Sobe e
 * desce pelo GitHub Actions (.github/workflows/aws.yml); ver docs/AWS.md.
 *
 * Híbrido, por custo (nada pago fora dos créditos da conta): os três
 * processos do app rodam no ECS Fargate; banco no Neon (projeto PRÓPRIO, para
 * não dividir a cota de compute com a produção) e fila no CloudAMQP (prefixo
 * próprio de filas), que são de graça.
 *
 *   navegador → CloudFront (HTTPS) ⇢ VPC origin (rede privada da AWS)
 *            → load balancer INTERNO, em sub-rede privada → web (Fargate)
 *   worker e payments (Fargate) consomem a fila; os três falam com o
 *   Neon e o CloudAMQP pela internet (sem NAT: tarefa com IP público e
 *   nenhuma porta aberta para fora).
 */

const config = new pulumi.Config();
const region = aws.config.requireRegion();

// Imagens: o workflow constrói, manda para o ECR da base e passa a tag.
const webImage = config.require("webImage");
const workerImage = config.require("workerImage");
// Segredos que vêm de fora (secrets do GitHub, ver docs/AWS.md).
const neonOwnerUrl = config.requireSecret("neonOwnerUrl");
const rabbitmqUrl = config.requireSecret("rabbitmqUrl");
const stripePublishableKey = config.get("stripePublishableKey");
const stripeSecretKey = config.getSecret("stripeSecretKey");
/** Popular o banco (apaga e recria os dados): só no primeiro "subir". */
const seed = config.getBoolean("seed") ?? false;
/** Commit da imagem: o /api/health responde com ele, e o deploy confere. */
const version = config.require("version");

// Segredos gerados pela base: sobrevivem ao "derrubar", como o banco.
const base = new pulumi.StackReference(
  config.get("bootstrapStack") ?? `${pulumi.getOrganization()}/dystopia-bootstrap/${pulumi.getStack()}`,
);
const appDbPassword = base.requireOutput("appDbPassword") as pulumi.Output<string>;
const mfaEncryptionKey = base.requireOutput("mfaEncryptionKey") as pulumi.Output<string>;
const seedAdminPassword = base.requireOutput("seedAdminPassword") as pulumi.Output<string>;
// Teto de permissão: o deploy só consegue criar role que o carregue.
const workloadBoundary = base.requireOutput("workloadBoundaryArn") as pulumi.Output<string>;
// Tópico de e-mail dos alarmes: mora na base para a inscrição ser confirmada uma vez só.
const alertsTopic = base.requireOutput("alertsTopicArn") as pulumi.Output<string>;

// ---------------------------------------------------------------- bancos

/** Mesmo servidor, outro banco: pagamentos mora no mesmo projeto Neon. */
function withDatabase(url: string, database: string): string {
  const parsed = new URL(url);
  parsed.pathname = `/${database}`;
  return parsed.toString();
}

/** Mesmo banco, outro usuário: o app conecta como `dystopia_app` (só DML). */
function asApp(url: string, password: string): string {
  const parsed = new URL(url);
  parsed.username = "dystopia_app";
  parsed.password = password;
  return parsed.toString();
}

const ownerPaymentsUrl = neonOwnerUrl.apply((url) => withDatabase(url, "dystopia_payments"));
const appStoreUrl = pulumi.all([neonOwnerUrl, appDbPassword]).apply(([url, password]) => asApp(url, password));
const appPaymentsUrl = pulumi.all([ownerPaymentsUrl, appDbPassword]).apply(([url, password]) => asApp(url, password));

// ---------------------------------------------------------------- rede

// Duas camadas, sem NAT gateway (cobra por hora):
// - privadas (sem rota para a internet): o load balancer, interno — só o
//   CloudFront chega nele, pela VPC origin;
// - públicas: as tarefas, com IP público só para SAIR (Neon, CloudAMQP,
//   Stripe, ECR); nenhuma porta delas aceita conexão de fora.
const vpc = new aws.ec2.Vpc("vpc", {
  cidrBlock: "10.20.0.0/16",
  enableDnsHostnames: true,
  enableDnsSupport: true,
  tags: { Name: "dystopia-aws" },
});
const internet = new aws.ec2.InternetGateway("internet", { vpcId: vpc.id });
const publicRoutes = new aws.ec2.RouteTable("public", {
  vpcId: vpc.id,
  routes: [{ cidrBlock: "0.0.0.0/0", gatewayId: internet.id }],
});

// O load balancer exige duas zonas. Ficam de fora as que a VPC origin do
// CloudFront não atende (lista da documentação da AWS, por id de zona).
const zones = aws.getAvailabilityZonesOutput({
  state: "available",
  excludeZoneIds: ["use1-az3", "usw1-az2", "apne1-az3", "cac1-az3"],
}).names;

function subnetPair(kind: "public" | "private", offset: number): aws.ec2.Subnet[] {
  return [0, 1].map(
    (index) =>
      new aws.ec2.Subnet(`${kind}-${index}`, {
        vpcId: vpc.id,
        cidrBlock: `10.20.${offset + index}.0/24`,
        availabilityZone: zones[index],
        tags: { Name: `dystopia-aws-${kind}-${index}` },
      }),
  );
}

const publicSubnets = subnetPair("public", 0);
const routeAssociations = publicSubnets.map(
  (subnet, index) => new aws.ec2.RouteTableAssociation(`public-${index}`, { subnetId: subnet.id, routeTableId: publicRoutes.id }),
);
const subnetIds = publicSubnets.map((subnet) => subnet.id);

// Tabela própria, sem rota nenhuma além da local: nada sai nem entra pela internet.
const privateRoutes = new aws.ec2.RouteTable("private", { vpcId: vpc.id });
const privateSubnets = subnetPair("private", 10);
privateSubnets.forEach(
  (subnet, index) => new aws.ec2.RouteTableAssociation(`private-${index}`, { subnetId: subnet.id, routeTableId: privateRoutes.id }),
);

const anywhere = [{ protocol: "-1", fromPort: 0, toPort: 0, cidrBlocks: ["0.0.0.0/0"] }];

// A entrada do load balancer é liberada só para o CloudFront, mais abaixo
// (depende da VPC origin existir). Saída: só para dentro da VPC.
const albSecurity = new aws.ec2.SecurityGroup("alb", {
  vpcId: vpc.id,
  description: "Load balancer interno: entrada so do CloudFront (VPC origin)",
  egress: [{ protocol: "tcp", fromPort: 3000, toPort: 3000, cidrBlocks: [vpc.cidrBlock], description: "app web" }],
});
const webSecurity = new aws.ec2.SecurityGroup("web", {
  vpcId: vpc.id,
  description: "App web: entrada so do load balancer",
  ingress: [{ protocol: "tcp", fromPort: 3000, toPort: 3000, securityGroups: [albSecurity.id], description: "load balancer" }],
  egress: anywhere,
});
const workerSecurity = new aws.ec2.SecurityGroup("worker", {
  vpcId: vpc.id,
  description: "Workers e tarefas avulsas: sem entrada",
  egress: anywhere,
});

// ---------------------------------------------------------------- segredos (SSM)

// Parameter Store (SecureString, camada padrão) e não Secrets Manager: o
// padrão é gratuito, o Secrets Manager cobra por segredo por mês. O ECS lê
// na hora de subir a tarefa; o valor não aparece na definição da tarefa.
function secretParameter(name: string, value: pulumi.Input<string>): aws.ssm.Parameter {
  return new aws.ssm.Parameter(name, { name: `/dystopia/aws/${name}`, type: "SecureString", tier: "Standard", value });
}

const secrets = {
  storeUrl: secretParameter("database-url", appStoreUrl),
  paymentsUrl: secretParameter("payments-database-url", appPaymentsUrl),
  ownerStoreUrl: secretParameter("owner-database-url", neonOwnerUrl),
  ownerPaymentsUrl: secretParameter("owner-payments-database-url", ownerPaymentsUrl),
  rabbitmqUrl: secretParameter("rabbitmq-url", rabbitmqUrl),
  mfaEncryptionKey: secretParameter("mfa-encryption-key", mfaEncryptionKey),
  appDbPassword: secretParameter("app-db-password", appDbPassword),
  seedAdminPassword: secretParameter("seed-admin-password", seedAdminPassword),
  stripeSecretKey: stripeSecretKey ? secretParameter("stripe-secret-key", stripeSecretKey) : undefined,
};

// ---------------------------------------------------------------- ECS: cluster, roles, logs

const logs = new aws.cloudwatch.LogGroup("logs", { name: "/dystopia/aws", retentionInDays: 7 });

const cluster = new aws.ecs.Cluster("cluster", {
  name: "dystopia",
  // Container Insights cobra à parte; os logs vão para o CloudWatch.
  settings: [{ name: "containerInsights", value: "disabled" }],
});

const ecsTasks = JSON.stringify({
  Version: "2012-10-17",
  Statement: [{ Effect: "Allow", Principal: { Service: "ecs-tasks.amazonaws.com" }, Action: "sts:AssumeRole" }],
});

// Quem SOBE a tarefa (puxa a imagem, lê os segredos, escreve o log)…
const executionRole = new aws.iam.Role("execution", {
  namePrefix: "dystopia-exec-",
  assumeRolePolicy: ecsTasks,
  permissionsBoundary: workloadBoundary,
});
const executionEcs = new aws.iam.RolePolicyAttachment("execution-ecs", {
  role: executionRole.name,
  policyArn: "arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy",
});
const executionSecrets = new aws.iam.RolePolicy("execution-secrets", {
  role: executionRole.id,
  policy: pulumi.jsonStringify({
    Version: "2012-10-17",
    Statement: [
      {
        Effect: "Allow",
        Action: "ssm:GetParameters",
        Resource: Object.values(secrets).flatMap((parameter) => (parameter ? [parameter.arn] : [])),
      },
    ],
  }),
});
// …e quem RODA dentro dela: o app não chama API da AWS, então nenhuma permissão.
const taskRole = new aws.iam.Role("task", {
  namePrefix: "dystopia-task-",
  assumeRolePolicy: ecsTasks,
  permissionsBoundary: workloadBoundary,
});

type Container = {
  name: string;
  image: string;
  command?: string[];
  port?: number;
  environment: Record<string, pulumi.Input<string> | undefined>;
  secrets: Record<string, aws.ssm.Parameter | undefined>;
};

/** Comum aos processos do app. */
const appEnvironment = {
  NODE_ENV: "production",
  LOG_FORMAT: "json",
  // Mesmo CloudAMQP da produção, outras filas: as duas nunca se misturam.
  RABBITMQ_PREFIX: "dystopia_aws",
  ALLOW_CHECKOUT_SIMULATION: "1",
  PG_POOL_MAX: "5",
};

function taskDefinition(container: Container, size: { cpu: number; memory: number }): aws.ecs.TaskDefinition {
  const definition = pulumi.jsonStringify([
    {
      name: container.name,
      image: container.image,
      essential: true,
      command: container.command,
      portMappings: container.port ? [{ containerPort: container.port, protocol: "tcp" }] : [],
      environment: Object.entries(container.environment)
        .filter((entry): entry is [string, pulumi.Input<string>] => entry[1] !== undefined)
        .map(([name, value]) => ({ name, value })),
      secrets: Object.entries(container.secrets)
        .filter((entry): entry is [string, aws.ssm.Parameter] => entry[1] !== undefined)
        .map(([name, parameter]) => ({ name, valueFrom: parameter.arn })),
      logConfiguration: {
        logDriver: "awslogs",
        options: { "awslogs-group": logs.name, "awslogs-region": region, "awslogs-stream-prefix": container.name },
      },
      // SIGTERM (deploy): o worker termina o que pegou.
      stopTimeout: 30,
    },
  ]);
  return new aws.ecs.TaskDefinition(
    container.name,
    {
      family: `dystopia-${container.name}`,
      cpu: String(size.cpu),
      memory: String(size.memory),
      networkMode: "awsvpc",
      requiresCompatibilities: ["FARGATE"],
      // Graviton (ARM): ~20% mais barato que x86 no Fargate.
      runtimePlatform: { operatingSystemFamily: "LINUX", cpuArchitecture: "ARM64" },
      executionRoleArn: executionRole.arn,
      taskRoleArn: taskRole.arn,
      containerDefinitions: definition,
    },
    // Sem as duas permissões a tarefa não puxa a imagem nem lê os segredos.
    { dependsOn: [executionSecrets, executionEcs] },
  );
}

const small = { cpu: 256, memory: 512 };

// Pagamentos não recebe a URL do banco da loja: a fronteira é de dados.
const payments = taskDefinition(
  {
    name: "payments",
    image: workerImage,
    command: ["node", "--import", "tsx", "src/scripts/payments-worker.ts"],
    environment: appEnvironment,
    secrets: {
      PAYMENTS_DATABASE_URL: secrets.paymentsUrl,
      RABBITMQ_URL: secrets.rabbitmqUrl,
      STRIPE_SECRET_KEY: secrets.stripeSecretKey,
    },
  },
  small,
);

// Tarefas avulsas: rodam como DONO do banco (migração e seed mexem em schema).
const migrate = taskDefinition(
  {
    name: "migrate",
    image: workerImage,
    command: ["sh", "-c", "npm run db:migrate && npm run db:app-role"],
    // Cria o banco de pagamentos no primeiro "subir".
    environment: { ...appEnvironment, PAYMENTS_DATABASE_CREATE: "1" },
    secrets: {
      DATABASE_URL: secrets.ownerStoreUrl,
      PAYMENTS_DATABASE_URL: secrets.ownerPaymentsUrl,
      APP_DB_PASSWORD: secrets.appDbPassword,
    },
  },
  small,
);

const seedTask = taskDefinition(
  {
    name: "seed",
    image: workerImage,
    command: ["npm", "run", "db:seed"],
    environment: { ...appEnvironment, SEED_ALLOW_REMOTE: "1" },
    secrets: {
      DATABASE_URL: secrets.ownerStoreUrl,
      PAYMENTS_DATABASE_URL: secrets.ownerPaymentsUrl,
      SEED_ADMIN_PASSWORD: secrets.seedAdminPassword,
    },
  },
  { cpu: 512, memory: 1024 },
);

// ---------------------------------------------------------------- migração antes dos serviços

// O Pulumi roda a migração (tarefa avulsa) e só então atualiza os serviços:
// código novo nunca sobe antes do schema dele. Roda de novo a cada imagem
// nova (a revisão da definição muda); falhou, o `pulumi up` para aqui.
const runTask = path.join(__dirname, "scripts", "run-task.sh");
const subnetList = pulumi.all(subnetIds).apply((ids) => ids.join(","));
function runOnce(name: string, definition: aws.ecs.TaskDefinition, dependsOn: pulumi.Resource[]): command.local.Command {
  return new command.local.Command(
    name,
    {
      create: pulumi.interpolate`bash ${runTask} ${cluster.name} ${definition.arn} ${subnetList} ${workerSecurity.id} ${name}`,
      triggers: [definition.arn],
      environment: { AWS_REGION: region },
      logging: "stdoutAndStderr",
    },
    { dependsOn },
  );
}

const migration = runOnce("migration", migrate, [cluster, logs, internet, ...routeAssociations]);
const seeding = seed ? runOnce("seeding", seedTask, [migration]) : undefined;
const ready = seeding ? [migration, seeding] : [migration];

// ---------------------------------------------------------------- entrada: load balancer + CloudFront

// Interno, em sub-rede privada: não tem endereço na internet. Ninguém chega
// nele (nem com um CloudFront-Viewer-Address forjado) sem passar pelo CloudFront.
const loadBalancer = new aws.lb.LoadBalancer(
  "web",
  {
    loadBalancerType: "application",
    internal: true,
    securityGroups: [albSecurity.id],
    subnets: privateSubnets.map((subnet) => subnet.id),
    idleTimeout: 65,
    dropInvalidHeaderFields: true,
  },
  // A VPC origin exige internet gateway na VPC (não é usado para rotear).
  { dependsOn: [internet] },
);
const targets = new aws.lb.TargetGroup("web", {
  port: 3000,
  protocol: "HTTP",
  targetType: "ip",
  vpcId: vpc.id,
  deregistrationDelay: 30,
  // Só o processo web: com o banco fora, trocar a tarefa não resolve nada. Se
  // a loja funciona de verdade, quem confere é a compra de teste do workflow.
  healthCheck: { path: "/api/health", matcher: "200", interval: 30, timeout: 10, healthyThreshold: 2, unhealthyThreshold: 5 },
});
const listener = new aws.lb.Listener("http", {
  loadBalancerArn: loadBalancer.arn,
  port: 80,
  protocol: "HTTP",
  defaultActions: [{ type: "forward", targetGroupArn: targets.arn }],
});

// CloudFront → load balancer pela rede privada da AWS (VPC origin), sem
// passar pela internet. Sem custo adicional.
const vpcOrigin = new aws.cloudfront.VpcOrigin("web", {
  // A AWS fala em até 15 min, o mesmo que o provider espera por padrão.
  timeouts: { create: "30m", update: "30m", delete: "30m" },
  vpcOriginEndpointConfig: {
    name: "dystopia-web",
    arn: loadBalancer.arn,
    httpPort: 80,
    httpsPort: 443,
    originProtocolPolicy: "http-only",
    originSslProtocols: { items: ["TLSv1.2"], quantity: 1 },
  },
}, { dependsOn: [listener] });

// O CloudFront cria, junto com a VPC origin, um security group dele
// (CloudFront-VPCOrigins-Service-SG). Liberar SÓ ele — e não a lista de IPs
// do CloudFront — restringe a entrada às distribuições desta conta.
const cloudfrontSecurity = aws.ec2.getSecurityGroupOutput(
  {
    vpcId: vpc.id,
    filters: [{ name: "group-name", values: ["CloudFront-VPCOrigins-Service-SG*"] }],
  },
  { dependsOn: [vpcOrigin] },
);
new aws.vpc.SecurityGroupIngressRule("alb-from-cloudfront", {
  securityGroupId: albSecurity.id,
  referencedSecurityGroupId: cloudfrontSecurity.id,
  ipProtocol: "tcp",
  fromPort: 80,
  toPort: 80,
  description: "CloudFront (VPC origin)",
});

// Políticas gerenciadas da AWS, achadas pelo nome (os ids não mudam, mas o
// nome se lê).
const noCache = aws.cloudfront.getCachePolicyOutput({ name: "Managed-CachingDisabled" });
const staticCache = aws.cloudfront.getCachePolicyOutput({ name: "Managed-CachingOptimized" });
// Repassa tudo do navegador (cookies, Host — a Server Action confere Origin x
// Host) e os headers do CloudFront, entre eles o CloudFront-Viewer-Address.
const forwardAll = aws.cloudfront.getOriginRequestPolicyOutput({ name: "Managed-AllViewerAndCloudFrontHeaders-2022-06" });
const required = (id: string | undefined) => {
  if (!id) throw new Error("política gerenciada do CloudFront não encontrada");
  return id;
};

const cdn = new aws.cloudfront.Distribution("web", {
  enabled: true,
  isIpv6Enabled: true,
  comment: "dystopia-aws",
  // Só América do Norte e Europa: a faixa mais barata.
  priceClass: "PriceClass_100",
  origins: [
    {
      originId: "load-balancer",
      domainName: loadBalancer.dnsName,
      // HTTP, mas dentro da rede privada da AWS: HTTPS até a origem exigiria
      // um domínio próprio com certificado (docs/AWS.md › limites).
      vpcOriginConfig: { vpcOriginId: vpcOrigin.id, originReadTimeout: 60 },
    },
  ],
  defaultCacheBehavior: {
    targetOriginId: "load-balancer",
    viewerProtocolPolicy: "redirect-to-https",
    allowedMethods: ["GET", "HEAD", "OPTIONS", "PUT", "POST", "PATCH", "DELETE"],
    cachedMethods: ["GET", "HEAD"],
    cachePolicyId: noCache.apply((policy) => required(policy.id)),
    originRequestPolicyId: forwardAll.apply((policy) => required(policy.id)),
    compress: true,
  },
  // JS e CSS do Next têm hash no nome: podem ficar no cache da borda.
  orderedCacheBehaviors: [
    {
      pathPattern: "/_next/static/*",
      targetOriginId: "load-balancer",
      viewerProtocolPolicy: "redirect-to-https",
      allowedMethods: ["GET", "HEAD"],
      cachedMethods: ["GET", "HEAD"],
      cachePolicyId: staticCache.apply((policy) => required(policy.id)),
      compress: true,
    },
  ],
  restrictions: { geoRestriction: { restrictionType: "none" } },
  viewerCertificate: { cloudfrontDefaultCertificate: true },
});

// ---------------------------------------------------------------- web e worker

// Definidos depois do CloudFront porque precisam do endereço dele: sem
// SITE_URL, canonical, sitemap, Open Graph e os links dos e-mails apontariam
// para localhost (a URL da Vercel não existe aqui). O preço é o web e o
// worker subirem só depois de o CloudFront ficar pronto (a migração corre em
// paralelo com ele).
const siteUrl = pulumi.interpolate`https://${cdn.domainName}`;

const web = taskDefinition(
  {
    name: "web",
    image: webImage,
    port: 3000,
    environment: {
      ...appEnvironment,
      SITE_URL: siteUrl,
      APP_VERSION: version,
      // O Fargate pode trocar o HOSTNAME da imagem: o Next escuta neste.
      HOSTNAME: "0.0.0.0",
      // IP do cliente para o limite de tentativas: o que o CloudFront escreveu.
      TRUST_PROXY_HEADERS: "cloudfront",
      // Fotos enviadas pelo painel: disco da tarefa (some num novo deploy).
      UPLOADS_DIR: "/tmp/dystopia-uploads",
      STRIPE_PUBLISHABLE_KEY: stripePublishableKey,
    },
    secrets: {
      DATABASE_URL: secrets.storeUrl,
      PAYMENTS_DATABASE_URL: secrets.paymentsUrl,
      RABBITMQ_URL: secrets.rabbitmqUrl,
      MFA_ENCRYPTION_KEY: secrets.mfaEncryptionKey,
    },
  },
  { cpu: 512, memory: 1024 },
);

const worker = taskDefinition(
  {
    name: "worker",
    image: workerImage,
    // Pagamentos roda no serviço dele (abaixo), como no docker-compose. O
    // worker monta o e-mail de confirmação: precisa da URL pública também.
    environment: { ...appEnvironment, SITE_URL: siteUrl, WORKER_QUEUES: "saga,notifications" },
    secrets: {
      DATABASE_URL: secrets.storeUrl,
      PAYMENTS_DATABASE_URL: secrets.paymentsUrl,
      RABBITMQ_URL: secrets.rabbitmqUrl,
    },
  },
  small,
);

// ---------------------------------------------------------------- serviços

const network = (security: aws.ec2.SecurityGroup) => ({
  subnets: subnetIds,
  securityGroups: [security.id],
  assignPublicIp: true,
});
const rollback = { enable: true, rollback: true };

const webService = new aws.ecs.Service(
  "web",
  {
    name: "web",
    cluster: cluster.arn,
    taskDefinition: web.arn,
    desiredCount: 1,
    launchType: "FARGATE",
    networkConfiguration: network(webSecurity),
    loadBalancers: [{ targetGroupArn: targets.arn, containerName: "web", containerPort: 3000 }],
    healthCheckGracePeriodSeconds: 120,
    deploymentCircuitBreaker: rollback,
    waitForSteadyState: true,
  },
  { dependsOn: [listener, ...ready] },
);

// Fargate normal também nos workers: o Spot economizaria pouco mais de 1 centavo
// de dólar por hora e pode cair no meio de uma demonstração.
const workerServices = (
  [
    ["worker", worker],
    ["payments", payments],
  ] as const
).map(
  ([name, definition]) =>
    new aws.ecs.Service(
      name,
      {
        name,
        cluster: cluster.arn,
        taskDefinition: definition.arn,
        desiredCount: 1,
        launchType: "FARGATE",
        networkConfiguration: network(workerSecurity),
        deploymentCircuitBreaker: rollback,
        waitForSteadyState: true,
      },
      { dependsOn: [...ready] },
    ),
);

// ---------------------------------------------------------------- alarmes e painel

// Quebrou de madrugada, chega e-mail. São 5 alarmes, 1 métrica própria e 1
// painel: cabe na camada gratuita do CloudWatch (10, 10 e 3). Nascem depois dos
// serviços, para a subida não disparar alarme.
const running = { dependsOn: [webService, ...workerServices] };
const errorMetric = { namespace: "Dystopia", name: "ErrosNoLog" };
new aws.cloudwatch.LogMetricFilter("errors", {
  logGroupName: logs.name,
  // O logger do app escreve JSON com `level` (src/lib/logger.ts).
  pattern: '{ $.level = "error" }',
  metricTransformation: { ...errorMetric, value: "1" },
});

const albMetric = { LoadBalancer: loadBalancer.arnSuffix };
const targetMetric = { ...albMetric, TargetGroup: targets.arnSuffix };
// Só o disparo: com aviso de "voltou ao normal", cada subida mandaria 5 e-mails.
const notify = { alarmActions: [alertsTopic] };

new aws.cloudwatch.MetricAlarm(
  "site-down",
  {
    name: "dystopia-site-fora-do-ar",
    alarmDescription: "Nenhuma tarefa web saudável no load balancer há 3 minutos.",
    namespace: "AWS/ApplicationELB",
    metricName: "HealthyHostCount",
    dimensions: targetMetric,
    statistic: "Minimum",
    period: 60,
    evaluationPeriods: 3,
    comparisonOperator: "LessThanThreshold",
    threshold: 1,
    treatMissingData: "breaching",
    ...notify,
  },
  running,
);
new aws.cloudwatch.MetricAlarm(
  "site-errors",
  {
    name: "dystopia-site-com-erro",
    alarmDescription: "5 ou mais respostas 5xx do app em 5 minutos.",
    namespace: "AWS/ApplicationELB",
    metricName: "HTTPCode_Target_5XX_Count",
    dimensions: albMetric,
    statistic: "Sum",
    period: 300,
    evaluationPeriods: 1,
    comparisonOperator: "GreaterThanOrEqualToThreshold",
    threshold: 5,
    treatMissingData: "notBreaching",
    ...notify,
  },
  running,
);
new aws.cloudwatch.MetricAlarm(
  "log-errors",
  {
    name: "dystopia-erro-no-log",
    alarmDescription: "Erro registrado pelo app (inclui saga parada e mensagem que esgotou as tentativas).",
    namespace: errorMetric.namespace,
    metricName: errorMetric.name,
    statistic: "Sum",
    period: 300,
    evaluationPeriods: 1,
    comparisonOperator: "GreaterThanOrEqualToThreshold",
    threshold: 1,
    treatMissingData: "notBreaching",
    ...notify,
  },
  running,
);
// Os workers não têm load balancer: tarefa de pé manda CPU todo minuto, e a
// falta do dado é o sinal de que ela parou.
for (const name of ["worker", "payments"]) {
  new aws.cloudwatch.MetricAlarm(
    `${name}-down`,
    {
      name: `dystopia-${name}-parado`,
      alarmDescription: `O serviço ${name} não manda sinal há 5 minutos: a fila dele não anda.`,
      namespace: "AWS/ECS",
      metricName: "CPUUtilization",
      dimensions: { ClusterName: cluster.name, ServiceName: name },
      statistic: "SampleCount",
      period: 60,
      evaluationPeriods: 5,
      comparisonOperator: "LessThanThreshold",
      threshold: 1,
      treatMissingData: "breaching",
      ...notify,
    },
    running,
  );
}

const widget = (title: string, x: number, y: number, metrics: unknown[], options: Record<string, unknown> = {}) => ({
  type: "metric",
  x,
  y,
  width: 12,
  height: 6,
  properties: { title, region, period: 60, stat: "Sum", metrics, ...options },
});
new aws.cloudwatch.Dashboard("dashboard", {
  dashboardName: "dystopia-aws",
  dashboardBody: pulumi.all([loadBalancer.arnSuffix, targets.arnSuffix]).apply(([alb, target]) => {
    const elb = (metric: string, options: Record<string, unknown> = {}) => [
      "AWS/ApplicationELB",
      metric,
      "LoadBalancer",
      alb,
      "TargetGroup",
      target,
      options,
    ];
    const ecs = (metric: string) =>
      ["web", "worker", "payments"].map((name) => ["AWS/ECS", metric, "ClusterName", "dystopia", "ServiceName", name]);
    return JSON.stringify({
      widgets: [
        widget("Requisições e erros 5xx", 0, 0, [elb("RequestCount"), elb("HTTPCode_Target_5XX_Count")]),
        widget("Tempo de resposta (s)", 12, 0, [
          elb("TargetResponseTime", { stat: "p50", label: "metade" }),
          elb("TargetResponseTime", { stat: "p95", label: "95%" }),
        ]),
        widget("CPU (%)", 0, 6, ecs("CPUUtilization"), { stat: "Average" }),
        widget("Memória (%)", 12, 6, ecs("MemoryUtilization"), { stat: "Average" }),
        widget("Erros no log", 0, 12, [[errorMetric.namespace, errorMetric.name]]),
      ],
    });
  }),
});

export const url = siteUrl;
export const loadBalancerDns = loadBalancer.dnsName;
export const clusterName = cluster.name;
export const logGroup = logs.name;
