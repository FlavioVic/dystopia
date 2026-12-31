import type { Metadata } from "next";
import Image from "next/image";
import { Suspense } from "react";
import { PageHeader, Sector, buttonPrimary, buttonSecondary, gridCell, gridFrame } from "@/components/Kit";
import { getLiveAwsAddress } from "@/lib/aws-environment";
import { canonical } from "@/lib/seo";

export const metadata: Metadata = {
  title: "DYSTOPIA na AWS",
  description:
    "A mesma loja rodando na AWS com Pulumi: rede, load balancer, containers e alarmes descritos em código, com prova de cada subida.",
  alternates: canonical("/aws"),
};

const REPO = "https://github.com/FlavioVic/dystopia";

/** Medido nos runs do workflow AWS; os links ficam em docs/AWS.md › Prova. */
const NUMBERS = [
  { value: "50+", label: "recursos criados por código" },
  { value: "3", label: "containers: loja, pedidos e pagamentos" },
  { value: "16 min", label: "para a infraestrutura subir do zero" },
  { value: "US$ 0,09", label: "por hora ligada (estimativa)" },
];

const PATH = [
  { title: "CloudFront", text: "Recebe o acesso em HTTPS e guarda JS e CSS em cache." },
  {
    title: "Load balancer interno",
    text: "Não tem endereço na internet. Só a CloudFront chega nele, pela rede da AWS.",
  },
  {
    title: "Containers no ECS Fargate",
    text: "A loja, os pedidos e os pagamentos rodam separados, em processadores ARM.",
  },
  {
    title: "PostgreSQL e RabbitMQ",
    text: "Bancos separados para loja e pagamentos. As filas ligam um processo ao outro.",
  },
];

const DECISIONS = [
  {
    title: "Nenhuma chave da AWS guardada",
    text: "O GitHub troca um token por um acesso de até 2 horas, e só a branch principal consegue.",
  },
  {
    title: "Compra de teste a cada subida",
    text: "Um navegador compra pelo endereço público: um pagamento aprovado e um recusado, que devolve o estoque.",
  },
  {
    title: "Avisa quando quebra",
    text: "Cinco alarmes por e-mail: loja fora do ar, respostas com erro, erro no log e cada processo parado.",
  },
  {
    title: "Desliga sozinha",
    text: "Toda noite um agendamento apaga tudo o que gasta por hora. A produção segue na Vercel.",
  },
];

async function LiveStatus() {
  const address = await getLiveAwsAddress();
  if (!address) {
    return <p>Desligada agora. Ela sobe para demonstração e desliga sozinha, para não gastar à toa.</p>;
  }
  return (
    <div className="flex flex-wrap items-center gap-4">
      <p>No ar agora, em um endereço da CloudFront.</p>
      <a href={address} target="_blank" rel="noreferrer" className={buttonPrimary}>
        Abrir a loja na AWS
      </a>
    </div>
  );
}

/** O link que não muda: o endereço da AWS troca a cada subida e some ao desligar. */
export default function AwsPage() {
  return (
    <>
      <div className="mx-auto max-w-4xl px-4 py-12 sm:px-6 lg:px-8">
        <PageHeader
          label="Registro / Infraestrutura"
          title="A mesma loja, na AWS"
          description="A produção da DYSTOPIA roda na Vercel, que esconde a infraestrutura. Aqui ela está toda em código, com Pulumi e TypeScript: um comando cria o ambiente na AWS, outro apaga."
        />
        <div className="mt-8 text-foreground" aria-live="polite">
          <Suspense fallback={<p className="text-foreground-muted">Conferindo se está no ar.</p>}>
            <LiveStatus />
          </Suspense>
        </div>
        <figure className="mt-8">
          <Image
            src="/aws/loja.webp"
            alt="Inventário da DYSTOPIA aberto no endereço da CloudFront, com 28 itens registrados"
            width={1265}
            height={800}
            priority
            sizes="(min-width: 896px) 832px, 92vw"
            className="h-auto w-full border border-border"
          />
          <figcaption className="mt-3 text-sm text-foreground-muted">
            A loja servida pela AWS em 31 de dezembro de 2026.
          </figcaption>
        </figure>
      </div>

      <Sector tone="crimson" narrow>
        <h2 className="display-4 display-4--compact">A compra de teste</h2>
        <figure className="mt-6">
          <video
            src="/aws/compra.webm"
            poster="/aws/compra.webp"
            width={800}
            height={450}
            controls
            muted
            playsInline
            preload="none"
            aria-label="Gravação de duas compras de teste na AWS, sem som"
            className="h-auto w-full border border-border"
          />
          <figcaption className="mt-3 text-sm text-foreground-muted">
            Gravada pelo navegador automático, no endereço público da AWS, e reproduzida mais devagar. Na primeira
            compra o pagamento é aprovado. Na segunda ele é recusado, e o pedido se desfaz.
          </figcaption>
        </figure>
      </Sector>

      <Sector tone="graphite" narrow>
        <h2 className="display-4 display-4--compact">O que sobe</h2>
        <dl className={`mt-6 grid-cols-1 sm:grid-cols-2 ${gridFrame}`}>
          {NUMBERS.map((item) => (
            <div key={item.label} className={`flex flex-col-reverse justify-end gap-1 bg-background p-6 ${gridCell}`}>
              <dt className="text-sm text-foreground-muted">{item.label}</dt>
              <dd className="display-4">{item.value}</dd>
            </div>
          ))}
        </dl>
      </Sector>

      <Sector tone="bone" narrow>
        <h2 className="display-4 display-4--compact">O caminho de um acesso</h2>
        <ol className="mt-6 border border-border-faint">
          {PATH.map((step, i) => (
            <li key={step.title} className="flex gap-4 border-b border-border-faint px-5 py-4 last:border-b-0">
              <span className="serial w-6 shrink-0 pt-0.5 text-foreground-muted">{String(i + 1).padStart(2, "0")}</span>
              <span className="min-w-0">
                <span className="block font-medium">{step.title}</span>
                <span className="block text-sm text-foreground-muted">{step.text}</span>
              </span>
            </li>
          ))}
        </ol>
      </Sector>

      <Sector tone="graphite" narrow>
        <h2 className="display-4 display-4--compact">Como ela se cuida</h2>
        <ul className="mt-6 grid gap-4 sm:grid-cols-2">
          {DECISIONS.map((item) => (
            <li key={item.title} className="border border-border-faint bg-background p-5">
              <h3 className="font-semibold">{item.title}</h3>
              <p className="mt-2 text-sm leading-relaxed text-foreground-muted">{item.text}</p>
            </li>
          ))}
        </ul>
        <figure className="mt-8">
          <Image
            src="/aws/painel.webp"
            alt="Painel do CloudWatch com as requisições, os erros 5xx e o tempo de resposta da loja"
            width={1180}
            height={262}
            sizes="(min-width: 896px) 832px, 92vw"
            className="h-auto w-full border border-border"
          />
          <figcaption className="mt-3 text-sm text-foreground-muted">
            O painel na AWS durante a primeira compra de teste: requisições chegando e nenhum erro 5xx.
          </figcaption>
        </figure>
      </Sector>

      <div className="mx-auto flex max-w-4xl flex-wrap gap-4 px-4 py-12 sm:px-6 lg:px-8">
        <a href={`${REPO}/blob/main/docs/AWS.md`} target="_blank" rel="noreferrer" className={buttonPrimary}>
          Ver provas e decisões
        </a>
        <a href={`${REPO}/tree/main/infra`} target="_blank" rel="noreferrer" className={buttonSecondary}>
          Ver o código da infraestrutura
        </a>
      </div>
    </>
  );
}
