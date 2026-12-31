# DYSTOPIA

Loja virtual de peças de PC, com carrinho, checkout, conta de cliente e painel
de administração. O foco do projeto é a compra: se o pagamento é recusado, a
loja desfaz sozinha o que já tinha feito e devolve a peça ao estoque.

**Demo:** <https://dystopia-fv.vercel.app> (peças reais, preços fictícios, nada
é cobrado)

![Compra com Pix recusada: o pedido é cancelado e nada é cobrado](docs/screenshots/compra-recusada.gif)

## Teste em 3 passos

1. [Entre](https://dystopia-fv.vercel.app/entrar?volta=/produtos) com a conta
   de demonstração: `cliente@dystopia.dev`, senha `cliente123`.
2. Ponha uma peça no carrinho e vá até o checkout. Escolha Pix e, em **Modo
   demonstração**, marque **Recusar pagamento**. Confirme.
3. Na página do pedido, veja o resultado: pedido cancelado, com o motivo, e
   nenhuma cobrança.

A conta é pública. Não use nome, endereço nem telefone reais.

## O que vale olhar

- **A compra recusada se desfaz sozinha** (saga com compensação). São seis
  passos: estoque, cupom, cobrança, confirmação, carrinho e aviso. Pagamento
  recusado devolve o cupom e o estoque. Depois da cobrança aprovada, nada é
  desfeito sozinho: a loja tenta de novo e, se não der, para e avisa no painel,
  onde uma pessoa decide retomar ou estornar.
- **O pedido e a mensagem são gravados juntos** (outbox transacional com
  RabbitMQ). Se a fila estiver fora do ar, a mensagem espera no banco e sai
  quando ela volta. O que falha muitas vezes vai para uma fila separada (DLQ),
  e o painel mostra o erro.
- **Pagamento é um serviço à parte**, com processo e banco próprios. A loja
  pede a cobrança e recebe a resposta por mensagem. Cartão passa pelo Stripe em
  modo de teste; Pix e boleto são simulados. Na demo, por custo, ele roda junto
  do site, mas o banco continua separado.
- **Duas pessoas não compram a última peça** (atualização condicional no
  Postgres). O banco só baixa o estoque se ainda houver unidade, mesmo com
  pedidos ao mesmo tempo.
- **Os testes derrubam o sistema de propósito** (testes de caos). Eles matam o
  processo no meio de uma compra e cortam a rede até o banco e a fila. No fim,
  conferem que cada efeito aconteceu uma vez só.

## Como funciona

```mermaid
flowchart LR
    A([pedido gravado]) --> B[reserva o estoque] --> C[usa o cupom] --> D{cobra}
    D -- aprovado --> E[confirma, limpa o<br/>carrinho e avisa] --> F([pedido pago])
    D -- recusado --> G[devolve cupom<br/>e estoque] --> H([pedido cancelado])
    E -. "não andou" .-> I([para e avisa<br/>no painel])
```

Cada seta é uma mensagem ou um passo gravado no banco. Se um processo cair no
meio, outro continua de onde ele parou.

## Stack

- **Aplicação:** Next.js 16, React 19, TypeScript, Tailwind CSS 4, Zod
- **Dados e fila:** PostgreSQL, Drizzle, RabbitMQ
- **Testes:** `node:test`, Playwright, axe (acessibilidade), Lighthouse
- **Entrega:** Docker, GitHub Actions, Vercel (a demo)
- **Nuvem:** AWS com Pulumi, mais de 50 recursos descritos em código, ver
  [a página](https://dystopia-fv.vercel.app/aws) e [`docs/AWS.md`](docs/AWS.md)

## Rodar na sua máquina

Com Docker, a loja inteira:

```bash
docker compose --profile app up -d --build
docker compose --profile app run --rm migrate npm run db:seed
```

A loja abre em <http://localhost:3000>. As contas de teste e o passo a passo
para desenvolver estão em
[`docs/ARQUITETURA.md`](docs/ARQUITETURA.md#rodar-na-máquina); os testes, em
[`docs/TESTES.md`](docs/TESTES.md).

## Documentação

| Documento | O que tem |
|---|---|
| [Arquitetura](docs/ARQUITETURA.md) | camadas, regras do código e como estender |
| [Saga e fila](docs/SAGA-E-FILA.md) | o caminho de um pedido, passo a passo, e o que acontece em cada falha |
| [Decisões](docs/DECISOES.md) | por que cada escolha, o que ficou de fora e o preço pago |
| [Testes](docs/TESTES.md) | o que é testado e como rodar |
| [Segurança](docs/SEGURANCA.md) | defesas, revisões feitas e riscos aceitos |
| [Funcionalidades](docs/FUNCIONALIDADES.md) | telas, identidade visual, painel e modelagem do banco |
| [Deploy](docs/DEPLOY.md) e [AWS](docs/AWS.md) | como a loja vai ao ar |
| [Recuperação](docs/RECUPERACAO.md) | o que fazer quando algo quebra |

## Autor

**Flávio Victor**, desenvolvedor full stack:
[LinkedIn](https://www.linkedin.com/in/flaviovictor) ·
[GitHub](https://github.com/FlavioVic) ·
[outros projetos](https://dystopia-fv.vercel.app/portfolio)
