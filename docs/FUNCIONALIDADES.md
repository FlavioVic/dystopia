# Funcionalidades, identidade e modelagem

# Identidade visual

O design system "DYSTOPIA" trata a marca como uma instituição que já é dona da
cidade: contenção, disciplina, permanência. No código, isso vira regra:

- **Cinco cores** (`globals.css`): obsidian e graphite no fundo, steel e bone
  no neutro e **signal-red como cor de ação** — botões, faixas, índices, estado
  ativo. Texto vermelho pequeno usa um tom mais claro (`signal-text`, 5,5:1) para
  passar contraste. Sem gradiente, brilho ou sombra; camadas se separam por régua.
- **Cantos retos** em tudo (os raios do Tailwind são zerados no tema).
- **Tipografia**: Michroma em caixa alta para nomear, Inter Tight para ler, IBM
  Plex Mono para código, serial, preço e rótulo — auto-hospedadas.
- **Marca desenhada**, nunca digitada: o emblema "The Gate" e o nome vêm da
  geometria original (`src/lib/brand-geometry.ts`, `src/components/Logo.tsx`).
- **Voz** declarativa e sem exclamação ("A ordem é um serviço.", "Aquisição
  registrada."). Estado é dito por palavra num rótulo, não só por cor.
- **Imagens de produto**: no catálogo inicial, foto real quando a Wikimedia
  Commons tem o **modelo exato** sob licença livre (com crédito na página do
  produto e em `/creditos`); senão, placa técnica gerada (`npm run art`). Pelo
  painel, o admin envia as fotos que quiser (galeria de até 10).
- **Movimento** mecânico e curto, "entra, para": blocos revelados ao rolar,
  faixa contínua, linha vermelha no hover e o **clique mecânico** dos botões do
  kit (afundam 1px no toque e voltam). No hero da home, o emblema "The Gate" é
  o `EmblemSting` em SVG, em vermelho (`text-primary`): a construção se
  desenha em steel e corta seco para o emblema sólido (houve uma versão 3D,
  revertida; ADR 21 em `DECISOES.md`). A navegação entre
  páginas da loja usa o `<ViewTransition>` **nativo do React 19** (sem
  biblioteca, sem furar a CSP): corte seco na saída, o novo conteúdo assenta no
  lugar, cabeçalho e rodapé fixos. **Tudo desligado com
  `prefers-reduced-motion`.** A faixa contínua também para com o mouse em
  cima e com o foco nela, que entra no Tab e pega o foco no toque (WCAG
  2.2.2), sem botão de pausar.
- **Ação nunca é texto solto**: o que leva a algum lugar é botão (com borda, o
  `buttonSecondary`/`buttonCompact` do kit); link de referência é sublinhado.

O kit da linguagem gráfica (régua com índice, rótulo de classificação, botões,
grade com régua, campos de formulário) mora em `src/components/Kit.tsx`.

# Telas

| Pedido confirmado, com o andamento | Pagamento recusado: tudo desfeito |
|---|---|
| ![Pedido confirmado](screenshots/pedido-confirmado.webp) | ![Pedido compensado](screenshots/pedido-compensado.webp) |

| Painel de orquestração (`/admin/orquestracao`) |
|---|
| ![Orquestração](screenshots/admin-orquestracao.webp) |

| Assistente consultando o catálogo | E-mail de confirmação |
|---|---|
| ![Assistente](screenshots/assistente.webp) | ![E-mail](screenshots/email-compra.webp) |

| Serviços e orçamento | Portfólio |
|---|---|
| ![Serviços](screenshots/servicos.webp) | ![Portfólio](screenshots/portfolio.webp) |

| Produto com foto real e ficha técnica | Checkout com cupom |
|---|---|
| ![Produto](screenshots/produto.webp) | ![Checkout](screenshots/checkout.webp) |

| Painel admin | Celular |
|---|---|
| ![Admin](screenshots/admin-dashboard.webp) | ![Celular](screenshots/mobile-home.webp) |

Os prints são gerados contra um banco populado só pelo seed, com pedidos feitos
pelo próprio fluxo da loja num navegador de verdade (Playwright): uma compra
aprovada com cupom, uma recusada e uma com o gateway instável — por isso o
painel de orquestração mostra 2 de 3 concluídas e uma retentativa no passo de
pagamento. Quem escolhe a resposta do gateway é o modo demonstração
(`ALLOW_CHECKOUT_SIMULATION`). O do assistente é uma conversa real com o
modelo, no site publicado.

# Páginas da loja

- **Home**: fala com o cliente de serviço (orçamento) e com quem avalia o
  projeto. O botão "Testar a demo" leva a `/entrar?volta=/produtos`.
- **`/entrar`** mostra a conta de demonstração, com e-mail e senha. Os campos
  ficam vazios: a pessoa digita, e o login segue as mesmas regras.
- **`/sobre`** fala da **loja**, não do projeto: o que ela vende (categorias e
  os quatro serviços), como o atendimento funciona (solicitação, diagnóstico,
  execução com aprovação, entrega), os compromissos — com os valores das
  mesmas regras do checkout (frete grátis, parcelas) —, quem atende e o
  contato. No fim, o aviso de loja de demonstração e como testar uma compra.
  Como a loja foi construída fica no portfólio (`/portfolio#dystopia`) e no
  README.
- **Página do produto**: galeria com tela cheia; logo abaixo do botão de
  comprar, os **cupons em vigor** com "copiar código" (no fim da página,
  depois da ficha técnica, ninguém via).
- **Busca** do Postgres (português, sem acento, por prefixo, ordenada por
  relevância), com índice GIN; listagens paginadas.

# Conta do cliente

| Rota | O que faz |
|---|---|
| `/conta` | Dados da conta e histórico de pedidos (com o status real de cada um); no fim, privacidade: baixar os dados e excluir a conta |
| `/conta/dados` | Download em JSON de tudo o que a loja guarda sobre a pessoa (LGPD: acesso e portabilidade), sem o hash da senha; sem login, 401 |
| `/conta/enderecos` | Agenda de endereços: cadastrar, definir padrão, remover |
| `/conta/seguranca` | Trocar a senha (com a atual: os outros aparelhos saem, este fica); quantas sessões estão abertas e "sair dos outros aparelhos"; para o admin, o autenticador (cadastro por QR, códigos de recuperação, trocar de celular) |
| `/favoritos` | Arquivo de favoritos ("Salvar" na vitrine e na página do produto) |
| `/entrar/esqueci` | "Esqueci minha senha": manda um link por e-mail (30 minutos, uso único); `/entrar/redefinir` troca a senha e encerra os logins abertos. A conta demo não troca de senha por aqui |

- **Avaliações**: quem está logado avalia direto na página do produto (1 a 5
  estrelas, título e comentário opcionais). As estrelas ficam vermelhas ao
  passar o mouse e ao escolher, com "N de 5" ao lado. Uma avaliação por pessoa por
  produto — reenviar edita a sua. Quem já comprou o item ganha o selo *aquisição
  verificada* (checado contra pedidos pagos), e a média/contagem do produto são
  recalculadas na mesma transação da escrita.
- **Excluir a conta** (LGPD, eliminação): em `/conta`, pedindo a senha de novo.
  Apaga numa transação a conta, os endereços, os pedidos, as avaliações, os
  favoritos, os pedidos de orçamento e os e-mails enviados
  (`application/account-privacy.ts`). Admin e conta demo não se excluem.
- **Login volta para onde a pessoa estava**: página que exige conta (checkout,
  conta, favoritos, pedido, avaliar um produto) manda para `/entrar?volta=…`,
  e o login — inclusive pelo cadastro e pela verificação do admin — devolve a
  pessoa lá. Só vale caminho interno do próprio site; qualquer outro valor cai
  no destino de sempre (`/conta`).
- **Endereços**: o endereço digitado no checkout entra na agenda, e os salvos
  aparecem como opção no próximo pedido. Endereço usado em pedido não pode ser
  removido (a FK é `RESTRICT` de propósito) — a interface explica em vez de
  estourar erro.
- **Favoritos**: o "Salvar" aparece em toda a vitrine com **uma** query por
  request (React `cache()` + um componente de servidor que resolve o estado),
  não uma por card.

# Assistente

Botão fixo no canto da loja que abre uma conversa com um modelo de linguagem
(Groq, plano grátis). Ele não "sabe" o catálogo de cor: consulta o sistema por
ferramentas, como uma tela faria.

- **Busca produtos** por termo, categoria e preço máximo ("placa de vídeo até
  R$ 3.000"), com estoque primeiro e link para a página do produto.
- **Pedidos** da pessoa logada (lista e detalhe). Visitante é mandado entrar; o
  dono do pedido vem da sessão, nunca da conversa.
- **Orçamento de serviço**: coleta os dados, mostra o resumo, e só registra
  depois do "sim" — pelo mesmo fluxo e limite do formulário de /servicos.
- **Dúvidas e suporte**: frete, pagamento, cupons ativos, conta e carrinho, a
  partir das mesmas constantes que o checkout usa.

Proteções: limite de mensagens por IP (rajada e dia), teto diário do site
inteiro (passou dele, o assistente avisa que volta mais tarde sem chamar o
provedor, e o painel acusa um alerta crítico), só chamada da própria página,
histórico com teto de tamanho, link só para página do site, conversa guardada
só na aba (`sessionStorage`). Limite do provedor estourado vira "tente de novo
em N s".

# Painel admin

Entre com o usuário admin do seed e acesse [`/admin`](http://localhost:3000/admin)
(o link também aparece em `/conta`). Visitante ou cliente que tentar entrar é
redirecionado para `/entrar`, e as Server Actions do painel checam papel e MFA
antes de escrever.

**Duas etapas obrigatórias.** O painel exige senha + código de um app
autenticador (TOTP). No primeiro login, o admin é mandado para
`/conta/seguranca`: escaneia o QR, confirma com o primeiro código e recebe 10
códigos de recuperação (uso único, só aparecem uma vez). Nos logins seguintes,
depois da senha vem `/entrar/verificacao`; até digitar o código, a sessão não
vale como login para nada. Só o admin tem MFA: a conta demo de cliente tem
senha pública, e quem ligasse MFA nela trancaria os outros visitantes para
fora.

| Rota | O que faz |
|---|---|
| `/admin` | Receita, nº de pedidos, produtos ativos, estoque baixo + últimos pedidos |
| `/admin/pedidos` | Todos os pedidos (cliente, data, itens, status, total) |
| `/admin/pedidos/[orderNumber]` | Itens, totais, endereço, pagamento, troca de status, a saga do pedido e **Estornar**: devolve o pagamento de verdade (saga de estorno), o estoque e o cupom quando a mercadoria não saiu, e avisa o cliente por e-mail. Pedido pago não vira reembolsado nem cancelado pelo select de status |
| `/admin/produtos` | Lista com preço/estoque e toggles de "ativo" e "destaque" |
| `/admin/produtos/novo` · `/admin/produtos/[id]` | Criar e editar produto, com variantes (tamanho/cor, SKU, preço e estoque próprios) e **galeria de até 10 fotos**: enviar (JPEG, PNG, WebP ou AVIF, até 3 MB), escolher a principal, ordenar, descrever e remover |
| `/admin/cupons` · `/admin/cupons/novo` · `/admin/cupons/[id]` | Cupons: percentual ou valor fixo, pedido mínimo, limite de usos e validade |
| `/admin/orcamentos` | Pedidos de orçamento dos serviços (protocolo, contato, detalhes) e o andamento de cada um: novo, em contato, fechado, arquivado |
| `/admin/orquestracao` | Sagas (checkout parado: **Retomar** ou **Estornar e cancelar**; compensação que travou: **Desfazer de novo**), filas do RabbitMQ, outbox, DLQ (com reprocessamento), notificações, reconciliação e a última **conciliação entre pagamentos e pedidos** (cada divergência também é alerta crítico no topo do painel) |

# Modelagem do banco

Dois bancos. O da **loja** (`src/db/schema.ts`, migrations em `drizzle/`) e o
de **pagamentos** (`src/services/payments/schema.ts`, migrations em
`drizzle-payments/`). As cobranças, só o processo de pagamentos lê; da `outbox`
de lá, o painel mede o atraso e o worker apaga o que já é antigo. A cobrança saiu do
banco da loja na migration `0015`; o pedido guarda só o resumo que veio na
resposta (meio, status, provedor e id da transação).

| Domínio | Tabelas |
|---|---|
| Contas e acesso | `users`, `addresses`, `sessions`, `known_devices`, `password_resets`, `mfa_credentials`, `mfa_recovery_codes`, `rate_limits` |
| Catálogo | `categories`, `products`, `product_images`, `product_variants` |
| Carrinho | `carts`, `cart_items` |
| Pedidos | `orders`, `order_items`, `order_events`, `coupons` |
| Social | `reviews`, `wishlist_items` |
| Serviços | `service_requests` |
| Orquestração | `sagas`, `saga_steps`, `outbox`, `notifications`, `payment_reconciliations`, `payment_ledger_entries`, `erased_orders` |
| Banco de pagamentos | `payments` e a `outbox` dele |

Decisões de design:

- **Preços em centavos** (`integer`) em vez de float, para evitar erro de arredondamento.
- **Snapshots de preço** em `cart_items` e `order_items` — o preço do produto pode mudar depois da compra, então guardamos o valor no momento da operação. No carrinho, o snapshot é só referência: o checkout cobra o preço de agora, e quando os dois diferem o carrinho e o resumo do checkout avisam ("baixou/subiu desde que entrou no carrinho: era R$ X"). Adicionar o item de novo, na página do produto, renova a referência.
- **Ficha técnica em lista** (`products.specs` é `jsonb` com `[{ label, value }]`) — a ordem de exibição importa e cada categoria tem rótulos próprios (VRAM, soquete, TDP…).
- **Variantes flexíveis** (`product_variants.attributes` é `jsonb`) — um produto pode ter tamanho, cor, ou nenhuma variação, sem precisar de colunas fixas para cada atributo possível.
- **Categorias hierárquicas** (`categories.parent_id` auto-referenciado) — dá para ter subcategorias no futuro sem migrar o schema de novo.
- **Carrinho de visitante** (`carts.session_token` nullable junto de `user_id` nullable) — permite carrinho antes do login.
- **Status de pedido é máquina de estados** (`src/lib/domain/order-status.ts`): "entregue → pendente" não existe, nem no admin nem na saga.
- **Chave de idempotência no pagamento** (`payments.idempotency_key`, unique, no banco de pagamentos) — reexecutar o passo não cria segunda cobrança.
- Ver os schemas completos, comentados, em [`src/db/schema.ts`](../src/db/schema.ts) e [`src/services/payments/schema.ts`](../src/services/payments/schema.ts).

**Galeria na loja.** A página do produto mostra todas as fotos: setas e
contador na foto grande, miniaturas que rolam de lado no celular, e clique na
foto para tela cheia (setas, ← → do teclado, Esc e deslizar o dedo). Foto
aparece inteira; só a placa técnica gerada (SVG) preenche o quadro.
