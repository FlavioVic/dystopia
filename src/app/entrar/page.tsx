import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { AuthForm } from "@/components/AuthForm";
import { DemoLogin } from "@/components/DemoLogin";
import { isCheckoutSimulationEnabled } from "@/lib/checkout-simulation";
import { getCurrentUser } from "@/lib/data/auth";
import { safeReturnPath } from "@/lib/return-path";
import { PRIVATE_PAGE } from "@/lib/seo";

export const metadata: Metadata = { title: "Entrar", robots: PRIVATE_PAGE };

export default async function LoginPage({ searchParams }: PageProps<"/entrar">) {
  const { senha, volta } = await searchParams;
  // Para onde voltar depois de entrar (`?volta=/checkout`), conferido aqui e de
  // novo na Server Action: o campo escondido também é palpite do navegador.
  const returnTo = safeReturnPath(volta);
  const user = await getCurrentUser();
  if (user) redirect(returnTo ?? "/conta");
  const notice = senha === "redefinida" ? "Senha redefinida. Entre com a senha nova." : undefined;
  return (
    <AuthForm mode="login" notice={notice} returnTo={returnTo}>
      <DemoLogin simulationEnabled={isCheckoutSimulationEnabled()} />
    </AuthForm>
  );
}
