import { NextResponse, type NextRequest } from "next/server";
import { buildCsp } from "@/lib/csp";
import { PATHNAME_HEADER } from "@/lib/return-path";

/**
 * Nonce novo a cada request para CSP. O Next lê o nonce do header da request e
 * aplica nos scripts dele; os `<script>` escritos à mão no layout leem de
 * `x-nonce`. Todas as páginas já são dinâmicas (o layout lê sessão e
 * carrinho), então o nonce não custa cache.
 *
 * De carona, o caminho pedido vai em `x-pathname` (no lugar do que o
 * navegador tiver mandado): é por ele que o `requireAdmin` do painel sabe
 * para onde voltar depois do login.
 */
export function proxy(request: NextRequest) {
  const nonce = Buffer.from(crypto.randomUUID()).toString("base64");
  const csp = buildCsp(nonce, { dev: process.env.NODE_ENV === "development" });

  const requestHeaders = new Headers(request.headers);
  requestHeaders.set("x-nonce", nonce);
  requestHeaders.set("Content-Security-Policy", csp);
  requestHeaders.set(PATHNAME_HEADER, `${request.nextUrl.pathname}${request.nextUrl.search}`);

  const response = NextResponse.next({ request: { headers: requestHeaders } });
  response.headers.set("Content-Security-Policy", csp);
  return response;
}

export const config = {
  matcher: [
    {
      // Asset estático, imagem otimizada e rota de API não renderizam HTML.
      // Pastas de public/ vão com a barra: sem ela, `portfolio` também
      // pulava a PÁGINA /portfolio, que saía sem CSP.
      source: "/((?!api|_next/static|_next/image|favicon.ico|images/|portfolio/).*)",
      missing: [
        { type: "header", key: "next-router-prefetch" },
        { type: "header", key: "purpose", value: "prefetch" },
      ],
    },
  ],
};
