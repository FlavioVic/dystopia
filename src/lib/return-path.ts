/**
 * Destino de volta depois do login (`/entrar?volta=/checkout`). Quem ia
 * finalizar a compra e foi mandado entrar volta para o checkout, não para a
 * conta.
 *
 * O valor vem da URL, então é palpite de quem a escreveu: aceito só caminho
 * DESTE site, normalizado e conferido no servidor antes de virar `redirect`.
 * Sem isso, `/entrar?volta=//golpe.dev` levaria a pessoa, recém-logada, para
 * outro domínio (open redirect). Módulo puro: a página, a Server Action e o
 * formulário no navegador leem a mesma regra.
 */

export const RETURN_PARAM = "volta";

/**
 * Header de request com o caminho (e a busca) da página pedida, posto pelo
 * `src/proxy.ts`. Layout não recebe a URL, e o do admin precisa dela para
 * mandar para `/entrar` levando o `?volta=`. É palpite como qualquer header
 * (onde o proxy não roda, ex. prefetch, chega o que o navegador mandou):
 * passa por `safeReturnPath` antes de virar destino.
 */
export const PATHNAME_HEADER = "x-pathname";

/** Origem fictícia só para o parser resolver o caminho; nunca sai daqui. */
const BASE = "http://dystopia.invalid";
const MAX_LENGTH = 512;

/** Voltar para a própria tela de acesso seria um laço; a API não é página. */
const NOT_A_DESTINATION = ["/entrar", "/cadastro", "/api"];

/**
 * O caminho interno, normalizado (`/a/../b` → `/b`), ou `null` se não for um.
 * Recusa: o que não começa com `/`; `//host` e `/\host` (o navegador lê como
 * outro domínio); esquema (`https:`, `javascript:`); barra invertida e
 * caractere de controle em qualquer lugar — o parser de URL do navegador lê
 * `\` como `/` e apaga tab e quebra de linha, então `/\t/golpe.dev` viraria
 * `//golpe.dev` depois de passar por aqui.
 */
export function safeReturnPath(raw: unknown): string | null {
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_LENGTH) return null;
  if (!value.startsWith("/") || value.startsWith("//")) return null;
  if (/[\\\u0000-\u001f\u007f]/.test(value)) return null;

  let url: URL;
  try {
    url = new URL(value, BASE);
  } catch {
    return null;
  }
  if (url.origin !== BASE) return null;

  const path = `${url.pathname}${url.search}${url.hash}`;
  // A normalização pode recriar o "//" do começo: `/..//golpe.dev` → `//golpe.dev`.
  if (path.startsWith("//")) return null;
  if (NOT_A_DESTINATION.some((page) => url.pathname === page || url.pathname.startsWith(`${page}/`))) return null;
  return path;
}

/**
 * Link para uma tela de acesso levando o destino junto:
 * `withReturnPath("/entrar", "/checkout")` → `/entrar?volta=%2Fcheckout`.
 * Destino inválido (ou nenhum) dá a tela sem `volta`.
 */
export function withReturnPath(
  page: "/entrar" | "/cadastro" | "/entrar/verificacao",
  returnTo: string | null | undefined,
): string {
  const safe = safeReturnPath(returnTo);
  return safe ? `${page}?${new URLSearchParams({ [RETURN_PARAM]: safe })}` : page;
}
