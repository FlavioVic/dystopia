import { timingSafeEqual } from "node:crypto";
import { checkOperationalAlerts } from "@/composition/alerts";
import { runInlineWorker } from "@/composition/worker";

/**
 * Cron de segurança do worker embutido: reconcilia, publica a outbox, drena o
 * RabbitMQ e faz a faxina e a conciliação entre pagamentos e pedidos que o
 * worker de pé faria. Pega o que nenhum request empurrou — retry que voltou da
 * fila de espera depois do fim do request, mensagem de um executor que morreu.
 * Chamado de hora em hora pelo GitHub Actions (`.github/workflows/cron-fila.yml`)
 * e uma vez por dia pela Vercel (`vercel.json` › crons), a rede de segurança
 * do agendador.
 *
 * Antes do dreno, confere os alertas da operação: o que for crítico vira
 * e-mail para quem opera (no máximo um por tipo por dia — ver
 * `composition/alerts.ts`), e o dreno logo abaixo já entrega.
 *
 * Os dois mandam `Authorization: Bearer $CRON_SECRET`. Sem o segredo
 * configurado a rota fica fechada: é endpoint público.
 */

export const maxDuration = 60;

function authorized(request: Request): boolean {
  const secret = process.env.CRON_SECRET;
  if (!secret) return false;
  const expected = Buffer.from(`Bearer ${secret}`);
  const received = Buffer.from(request.headers.get("authorization") ?? "");
  return received.length === expected.length && timingSafeEqual(received, expected);
}

export async function GET(request: Request): Promise<Response> {
  if (!authorized(request)) return Response.json({ error: "unauthorized" }, { status: 401 });
  const alerts = await checkOperationalAlerts();
  const report = await runInlineWorker({
    budgetMs: 45_000,
    waitForScheduled: true,
    reconcile: true,
    housekeeping: true,
    reconcilePayments: true,
  });
  return Response.json({ ...report, alerts });
}
