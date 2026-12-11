import Link from "next/link";
import { HeaderNav } from "@/components/HeaderNav";
import { Emblem, Logo } from "@/components/Logo";
import { LinkPending } from "@/components/LinkPending";

type Category = { slug: string; name: string };

/**
 * Contador do atalho. O "02" é o mostrador da marca e fica fora do leitor de
 * tela, que ouve "(2 itens)". O nome do link sai do texto, e não de um
 * aria-label: o que está escrito na tela tem que estar no nome (WCAG 2.5.3),
 * senão quem usa comando de voz diz "Carrinho" e o link não responde.
 */
function Count({ value }: { value: number }) {
  return (
    <>
      <span aria-hidden="true" className="font-mono text-foreground">
        {String(Math.min(value, 99)).padStart(2, "0")}
      </span>
      <span className="sr-only">{`(${value} ${value === 1 ? "item" : "itens"})`}</span>
    </>
  );
}

/**
 * Cabeçalho: marca, navegação principal (serviços primeiro) e atalhos de
 * conta e carrinho. A marca não tem conjunto de ícones: atalhos são rótulos.
 */
export function Header({
  categories,
  cartCount = 0,
  favoriteCount = 0,
  user = null,
}: {
  categories: Category[];
  cartCount?: number;
  favoriteCount?: number;
  user?: { name: string } | null;
}) {
  const shortcut =
    "label flex min-h-6 items-center gap-2 text-foreground-muted transition-colors hover:text-foreground";
  return (
    <header className="sticky top-0 z-40 border-b border-border bg-background/95 backdrop-blur-sm">
      <div className="mx-auto flex h-16 max-w-site items-center gap-3 px-3 min-[360px]:gap-4 min-[360px]:px-4 sm:gap-8 sm:px-6 lg:px-8">
        {/* No celular o lockup inteiro não cabe com os atalhos: fica o emblema.
            Os dois convivem no DOM (um é `sm:hidden`, o outro `hidden sm:inline-flex`),
            então sem isto a home — que consulta destaques e portfólio — era
            pré-renderizada duas vezes em cada página vista. O prefetch fica no
            lockup, que é o que aparece onde há banda de sobra. */}
        <Link prefetch={false} href="/" aria-label="DYSTOPIA — início" className="shrink-0 text-foreground sm:hidden">
          <Emblem size={28} className="text-primary" />
          <LinkPending />
        </Link>
        <span className="hidden sm:inline-flex">
          <Logo href="/" size={26} />
        </span>

        <HeaderNav categories={categories} />

        <nav aria-label="Atalhos" className="ml-auto flex shrink-0 items-center gap-3 min-[360px]:gap-4 sm:gap-5">
          {user ? (
            <>
              <Link href="/conta" className={shortcut}>
                <span className="hidden sm:inline">{user.name.split(" ")[0]}</span>
                <span className="sm:hidden">Conta</span>
              </Link>
              <Link href="/favoritos" className={`${shortcut} hidden md:flex`}>
                Arquivo<span className="sr-only"> de favoritos</span> <Count value={favoriteCount} />
              </Link>
            </>
          ) : (
            <Link href="/entrar" className={shortcut}>
              Entrar
            </Link>
          )}
          <Link href="/carrinho" className={`${shortcut} border border-border px-3 py-2 hover:border-primary`}>
            Carrinho <Count value={cartCount} />
          </Link>
        </nav>
      </div>
    </header>
  );
}
