/**
 * Alerta da operação por e-mail (o cron da fila chama): só o crítico, pela
 * outbox, e no máximo um por tipo de alerta por dia — mesmo com o cron
 * rodando de hora em hora, ou duas chamadas ao mesmo tempo.
 */

import assert from "node:assert/strict";
import { after, beforeEach, describe, it } from "node:test";
import { eq, like } from "drizzle-orm";
import { checkOperationalAlerts, notifyCriticalAlerts } from "@/composition/alerts";
import { db } from "@/db";
import { notifications, outbox, paymentReconciliations, rateLimits, sagas } from "@/db/schema";
import { ASSISTANT_BUDGET, ASSISTANT_BUDGET_KEY } from "@/lib/assistant/budget";
import type { Alert } from "@/lib/observability";
import { NOTIFICATION_DELIVER, operationalAlertDedupeKey } from "@/services/notifications";
import { closeDatabase, resetDatabase } from "../helpers/db";

beforeEach(resetDatabase);
after(closeDatabase);

const ADMIN = "operacao@exemplo.dev";
// 10/12/2026 às 14:00 em Brasília (UTC-3).
const NOW = new Date("2026-12-10T17:00:00Z");

const halted: Alert = {
  id: "halted-sagas",
  level: "critical",
  title: "1 saga parada depois do pagamento",
  detail: "O pagamento foi aprovado e um passo seguinte não andou.",
};
const dead: Alert = { id: "dead-letter", level: "critical", title: "2 mensagens na DLQ", detail: "Veja o erro." };
const lag: Alert = { id: "outbox-lag", level: "warning", title: "Outbox atrasada", detail: "O relay parou?" };

const opsNotifications = () => db.query.notifications.findMany({ where: like(notifications.dedupeKey, "ops-alert:%") });
const deliveries = () => db.query.outbox.findMany({ where: eq(outbox.type, NOTIFICATION_DELIVER) });

describe("alerta da operação por e-mail", () => {
  it("um e-mail por tipo por dia: o cron de hora em hora (e duas chamadas juntas) não manda outro", async () => {
    const first = await notifyCriticalAlerts([halted], { now: NOW, recipient: ADMIN });
    const later = await notifyCriticalAlerts([halted], {
      now: new Date(NOW.getTime() + 60 * 60_000),
      recipient: ADMIN,
    });
    const concurrent = await Promise.all([
      notifyCriticalAlerts([halted], { now: NOW, recipient: ADMIN }),
      notifyCriticalAlerts([halted], { now: NOW, recipient: ADMIN }),
    ]);

    assert.deepEqual(first.notified, ["halted-sagas"]);
    assert.deepEqual(later.notified, [], "uma hora depois, no mesmo dia: deduplicado");
    assert.deepEqual(later.alreadyNotified, ["halted-sagas"]);
    assert.deepEqual(
      concurrent.flatMap((report) => report.notified),
      [],
    );

    const rows = await opsNotifications();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].recipient, ADMIN);
    assert.equal(rows[0].dedupeKey, operationalAlertDedupeKey("halted-sagas", "2026-12-10"));
    assert.match(rows[0].subject, /saga parada/);
    assert.match(rows[0].body, /\/admin\/orquestracao/);
    assert.equal((await deliveries()).length, 1, "uma entrega só na outbox");
  });

  it("o dia vira à meia-noite de Brasília, e cada tipo de alerta tem o seu e-mail", async () => {
    // 23:59 e 00:01 em Brasília (02:59 e 03:01 UTC): dias diferentes.
    await notifyCriticalAlerts([halted], { now: new Date("2026-12-11T02:59:00Z"), recipient: ADMIN });
    await notifyCriticalAlerts([halted, dead], { now: new Date("2026-12-11T03:01:00Z"), recipient: ADMIN });

    const keys = (await opsNotifications()).map((row) => row.dedupeKey).sort();
    assert.deepEqual(keys, [
      "ops-alert:dead-letter:2026-12-11",
      "ops-alert:halted-sagas:2026-12-10",
      "ops-alert:halted-sagas:2026-12-11",
    ]);
    assert.equal((await deliveries()).length, 3);
  });

  it("aviso não vira e-mail, e sem destinatário nada é gravado", async () => {
    const onlyWarning = await notifyCriticalAlerts([lag], { now: NOW, recipient: ADMIN });
    const noRecipient = await notifyCriticalAlerts([halted], { now: NOW, recipient: null });

    assert.deepEqual(onlyWarning.critical, []);
    assert.equal(noRecipient.withoutRecipient, true);
    assert.deepEqual(noRecipient.notified, []);
    assert.equal((await opsNotifications()).length, 0);
    assert.equal((await deliveries()).length, 0);
  });

  it("do banco ao e-mail: saga parada vira alerta crítico com notificação na outbox", async () => {
    await db.insert(sagas).values({
      type: "checkout",
      correlationId: "DYS-2026-000042",
      status: "halted",
      payload: {},
      createdAt: new Date(NOW.getTime() - 2 * 24 * 60 * 60_000), // dois dias: ainda lembra
    });

    const report = await checkOperationalAlerts({ now: NOW, recipient: ADMIN });
    const again = await checkOperationalAlerts({ now: NOW, recipient: ADMIN });

    assert.ok("notified" in report, "a verificação não falhou");
    assert.deepEqual(report.notified, ["halted-sagas"]);
    assert.ok("alreadyNotified" in again);
    assert.deepEqual(again.alreadyNotified, ["halted-sagas"]);
    assert.equal((await opsNotifications()).length, 1);
  });

  it("do banco ao e-mail: divergência da última conciliação vira alerta crítico com notificação", async () => {
    await db.insert(paymentReconciliations).values({
      status: "finished",
      startedAt: new Date(NOW.getTime() - 10 * 60_000),
      finishedAt: new Date(NOW.getTime() - 9 * 60_000),
      findings: [
        {
          kind: "charge_without_order",
          reason: "order_cancelled",
          orderId: "00000000-0000-4000-8000-000000000042",
          orderNumber: "DYS-2026-000042",
          paymentId: "00000000-0000-4000-8000-000000000043",
          amountCents: 129_900,
        },
      ],
    });

    const report = await checkOperationalAlerts({ now: NOW, recipient: ADMIN });

    assert.ok("notified" in report, "a verificação não falhou");
    assert.deepEqual(report.notified, ["charge-without-order"]);
    const [row] = await opsNotifications();
    assert.equal(row.dedupeKey, operationalAlertDedupeKey("charge-without-order", "2026-12-10"));
    assert.match(row.body, /DYS-2026-000042/);
  });

  it("do banco ao e-mail: o teto do assistente esgotado vira alerta crítico", async () => {
    await db
      .insert(rateLimits)
      .values({ key: ASSISTANT_BUDGET_KEY, hits: ASSISTANT_BUDGET.limit, windowStartedAt: new Date() });

    const report = await checkOperationalAlerts({ now: NOW, recipient: ADMIN });

    assert.ok("notified" in report, "a verificação não falhou");
    assert.deepEqual(report.notified, ["assistant-budget"]);
    const [row] = await opsNotifications();
    assert.equal(row.dedupeKey, operationalAlertDedupeKey("assistant-budget", "2026-12-10"));
    assert.match(row.subject, /Assistente/);
  });

  it("teto do assistente com folga, ou janela vencida, não alerta", async () => {
    await db
      .insert(rateLimits)
      .values({ key: ASSISTANT_BUDGET_KEY, hits: ASSISTANT_BUDGET.limit - 1, windowStartedAt: new Date() });
    const withRoom = await checkOperationalAlerts({ now: NOW, recipient: ADMIN });
    await db
      .update(rateLimits)
      .set({ hits: ASSISTANT_BUDGET.limit, windowStartedAt: new Date(Date.now() - 25 * 60 * 60_000) })
      .where(eq(rateLimits.key, ASSISTANT_BUDGET_KEY));
    const expired = await checkOperationalAlerts({ now: NOW, recipient: ADMIN });

    assert.ok("critical" in withRoom && "critical" in expired);
    assert.deepEqual(withRoom.critical, []);
    assert.deepEqual(expired.critical, [], "janela de ontem: o teto já virou");
  });
});
