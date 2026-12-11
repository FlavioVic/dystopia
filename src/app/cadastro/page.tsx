import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { AuthForm } from "@/components/AuthForm";
import { getCurrentUser } from "@/lib/data/auth";
import { safeReturnPath } from "@/lib/return-path";
import { PRIVATE_PAGE } from "@/lib/seo";

export const metadata: Metadata = { title: "Criar conta", robots: PRIVATE_PAGE };

export default async function SignupPage({ searchParams }: PageProps<"/cadastro">) {
  const returnTo = safeReturnPath((await searchParams).volta);
  const user = await getCurrentUser();
  if (user) redirect(returnTo ?? "/conta");
  return <AuthForm mode="signup" returnTo={returnTo} />;
}
