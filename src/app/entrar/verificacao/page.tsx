import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { MfaLoginForm } from "@/components/MfaLoginForm";
import { getCurrentUser, getPendingMfaUser } from "@/lib/data/auth";
import { safeReturnPath, withReturnPath } from "@/lib/return-path";
import { PRIVATE_PAGE } from "@/lib/seo";

export const metadata: Metadata = { title: "Verificação em duas etapas", robots: PRIVATE_PAGE };

export default async function MfaVerificationPage({ searchParams }: PageProps<"/entrar/verificacao">) {
  // O destino de volta atravessa a segunda etapa: senha → código → página de origem.
  const returnTo = safeReturnPath((await searchParams).volta);
  const pending = await getPendingMfaUser();
  if (!pending) redirect((await getCurrentUser()) ? (returnTo ?? "/conta") : withReturnPath("/entrar", returnTo));

  return (
    <div className="mx-auto w-full max-w-sm px-4 py-16 sm:py-20">
      <p className="label text-foreground-muted">Acesso / Verificação</p>
      <h1 className="display-2 display-2--narrow mt-4">Segunda etapa</h1>
      <p className="mt-3 text-sm text-foreground-muted">
        Senha conferida para {pending.email}. Abra o app autenticador e digite o código de 6 dígitos.
      </p>
      <MfaLoginForm returnTo={returnTo} />
      <p className="mt-6 text-sm text-foreground-muted">
        Não é você?{" "}
        <Link href={withReturnPath("/entrar", returnTo)} className="text-foreground underline underline-offset-4">
          Voltar para o login
        </Link>
      </p>
    </div>
  );
}
