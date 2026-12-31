/**
 * "Estou de pé, e sou esta versão." É o que o load balancer do ambiente AWS
 * pergunta (infra/app) e o que o deploy confere depois de subir.
 *
 * Não consulta o banco, de propósito: se o banco cair, reiniciar o web não
 * resolve nada, e o ECS ficaria trocando uma tarefa boa por outra igual.
 */

export const dynamic = "force-dynamic";

export function GET(): Response {
  const version = process.env.APP_VERSION ?? process.env.VERCEL_GIT_COMMIT_SHA ?? "local";
  return Response.json({ status: "ok", version }, { headers: { "Cache-Control": "no-store" } });
}
