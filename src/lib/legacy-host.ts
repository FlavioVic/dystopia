/**
 * Domínio antigo de produção → domínio novo, com redirect permanente (308).
 *
 * O `dystopia-wheat.vercel.app` foi sorteio da Vercel; o projeto virou
 * `dystopia-fv` (PR #85), mas o domínio antigo seguiu servindo o site inteiro:
 * a mesma loja em dois endereços. O redirect leva link antigo (README de
 * antes, e-mail já enviado, favorito) para o mesmo caminho e a mesma busca no
 * domínio novo — o Next repassa a query sozinho.
 *
 * Mora no `redirects()` do next.config, não no `src/proxy.ts`: o redirect roda
 * antes do proxy e pega todo caminho (o proxy pula API, arquivos de `public/`
 * e prefetch), não acrescenta lógica ao proxy da CSP e, na Vercel, vira regra
 * de roteamento — não acorda função. A CSP com nonce não muda: um 308 não tem
 * HTML.
 *
 * Destino fixo, não `SITE_URL`: se o domínio de produção da Vercel voltasse a
 * ser o antigo, `SITE_URL` apontaria para ele mesmo e o redirect viraria laço.
 *
 * Fica de fora `/api/cron/`: o cron da Vercel não segue redirect (um 3xx
 * encerra a chamada) e a documentação não diz por qual host ele chama a
 * produção. Se fosse pelo antigo, a reserva diária do agendador morreria
 * calada. A rota exige o segredo de qualquer jeito.
 */

export const LEGACY_HOST = "dystopia-wheat.vercel.app";
export const CANONICAL_ORIGIN = "https://dystopia-fv.vercel.app";

export function legacyHostRedirects() {
  return [
    {
      source: "/:path((?!api/cron/).*)",
      // O Next lê o valor como regex ancorada; o ponto solto só casaria com um
      // host que nem chega a este projeto, e a forma literal vale também se a
      // borda comparar o texto puro.
      has: [{ type: "host" as const, value: LEGACY_HOST }],
      destination: `${CANONICAL_ORIGIN}/:path`,
      permanent: true,
    },
  ];
}
