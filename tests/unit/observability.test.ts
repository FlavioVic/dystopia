import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { alertDay, computeAlerts, criticalAlerts, DEFAULT_THRESHOLDS, formatDuration } from "@/lib/observability";

const healthyQueue = {
  dead: 0,
  broker: { status: "up" as const },
  outbox: { pending: 0, oldestPendingAgeMs: 0, failing: 0 },
  outboxesDown: [],
};
const healthySagas = { stuck: 0, failed: 0, halted: 0, overdueRemote: 0 };

describe("alertas da operação", () => {
  it("sistema saudável não alerta", () => {
    assert.deepEqual(computeAlerts(healthyQueue, healthySagas), []);
  });

  it("DLQ e compensação falha são críticos", () => {
    const alerts = computeAlerts({ ...healthyQueue, dead: 2 }, { ...healthySagas, failed: 1 });
    assert.deepEqual(
      alerts.map((a) => [a.id, a.level]),
      [
        ["compensation-failed", "critical"],
        ["dead-letter", "critical"],
      ],
    );
    assert.match(alerts[1].title, /2 mensagens na DLQ/);
    assert.match(alerts[0].title, /1 saga com/);
  });

  it("broker fora é crítico (e diz que nada se perdeu)", () => {
    const [alert] = computeAlerts({ ...healthyQueue, broker: { status: "down", error: "ECONNREFUSED" } }, healthySagas);
    assert.equal(alert.id, "broker-down");
    assert.equal(alert.level, "critical");
    assert.match(alert.detail, /outbox/);
  });

  it("banco de outbox sem resposta é crítico e diz qual", () => {
    const one = computeAlerts(
      { ...healthyQueue, outboxesDown: [{ name: "pagamentos", error: "getaddrinfo ENOTFOUND base" }] },
      healthySagas,
    );
    assert.deepEqual(
      one.map((a) => [a.id, a.level]),
      [["outbox-down", "critical"]],
    );
    assert.match(one[0].title, /^Banco da outbox pagamentos sem resposta$/);

    const two = computeAlerts(
      {
        ...healthyQueue,
        outboxesDown: [
          { name: "loja", error: "x" },
          { name: "pagamentos", error: "y" },
        ],
      },
      healthySagas,
    );
    assert.match(two[0].title, /^Bancos das outboxes loja, pagamentos sem resposta$/);
  });

  it("outbox só é atrasada se a mensagem mais velha passou do limite", () => {
    const outbox = (oldestPendingAgeMs: number) => ({ pending: 3, oldestPendingAgeMs, failing: 0 });
    assert.deepEqual(
      computeAlerts({ ...healthyQueue, outbox: outbox(400) }, healthySagas),
      [],
      "ciclo normal do relay",
    );

    const late = computeAlerts({ ...healthyQueue, outbox: outbox(90_000) }, healthySagas);
    assert.deepEqual(
      late.map((a) => a.id),
      ["outbox-lag"],
    );
    assert.match(late[0].title, /1 min/);
  });

  it("o limite de atraso é configurável", () => {
    const outbox = { pending: 1, oldestPendingAgeMs: 5_000, failing: 0 };
    const alerts = computeAlerts({ ...healthyQueue, outbox }, healthySagas, { outboxLagMs: 2_000 });
    assert.deepEqual(
      alerts.map((a) => a.id),
      ["outbox-lag"],
    );
  });

  it("saga sem progresso é aviso, não crítico (a reconciliação ainda pode resolver)", () => {
    const [alert] = computeAlerts(healthyQueue, { ...healthySagas, stuck: 3 });
    assert.equal(alert.id, "stuck-sagas");
    assert.equal(alert.level, "warning");
    assert.match(alert.title, /3 sagas sem progresso/);
  });

  it("passo remoto que estourou o prazo várias vezes é crítico", () => {
    const [alert] = computeAlerts(healthyQueue, { ...healthySagas, overdueRemote: 2 });
    assert.equal(alert.id, "remote-overdue");
    assert.equal(alert.level, "critical");
    assert.match(alert.title, /2 sagas esperando outro serviço além do prazo/);
  });

  it("saga parada depois do pagamento é crítica e diz que nada foi estornado", () => {
    const [alert] = computeAlerts(healthyQueue, { ...healthySagas, halted: 1 });
    assert.equal(alert.id, "halted-sagas");
    assert.equal(alert.level, "critical");
    assert.match(alert.title, /1 saga parada depois do pagamento/);
    assert.match(alert.detail, /Nada é estornado/);
  });

  it("teto do assistente esgotado é crítico (alguém decide: visita de verdade ou abuso); abaixo de 80%, nada", () => {
    const usage = (used: number) => ({ used, limit: 200, resetsInSeconds: 5 * 60 * 60 });
    assert.deepEqual(computeAlerts(healthyQueue, healthySagas, DEFAULT_THRESHOLDS, { assistant: usage(159) }), []);
    assert.deepEqual(computeAlerts(healthyQueue, healthySagas, DEFAULT_THRESHOLDS, { assistant: null }), []);

    const alerts = computeAlerts(healthyQueue, healthySagas, DEFAULT_THRESHOLDS, { assistant: usage(200) });
    assert.equal(alerts.length, 1, "no teto, só o crítico (o aviso de perto do teto sai)");
    const [alert] = alerts;
    assert.equal(alert.id, "assistant-budget");
    assert.equal(alert.level, "critical");
    assert.match(alert.title, /200 mensagens/);
    assert.match(alert.detail, /sem chamar o provedor/);
    assert.match(alert.detail, /5 h/, "diz quando o teto vira");
    assert.match(alert.detail, /ASSISTANT_DAILY_BUDGET/);
  });

  it("a partir de 80% do teto do assistente, aviso no painel (sem e-mail), com o que resta e quando vira", () => {
    const usage = (used: number) => ({ used, limit: 200, resetsInSeconds: 3 * 60 * 60 });
    for (const used of [160, 199]) {
      const [alert] = computeAlerts(healthyQueue, healthySagas, DEFAULT_THRESHOLDS, { assistant: usage(used) });
      assert.equal(alert.id, "assistant-budget-near");
      assert.equal(alert.level, "warning");
      assert.equal(criticalAlerts([alert]).length, 0, "aviso não vai por e-mail");
      assert.match(alert.title, new RegExp(`${used} de 200 mensagens`));
      assert.match(alert.detail, /3 h/);
      assert.match(alert.detail, /ASSISTANT_DAILY_BUDGET/);
    }
    const [last] = computeAlerts(healthyQueue, healthySagas, DEFAULT_THRESHOLDS, { assistant: usage(199) });
    assert.match(last.detail, /^1 mensagem resta/);
    // Teto pequeno: 80% de 3 arredonda para cima (3), então avisa só no teto.
    const tiny = { used: 2, limit: 3, resetsInSeconds: 60 };
    assert.deepEqual(computeAlerts(healthyQueue, healthySagas, DEFAULT_THRESHOLDS, { assistant: tiny }), []);
  });

  it("e-mail só para o crítico, e o dia do alerta é o de Brasília", () => {
    const alerts = computeAlerts({ ...healthyQueue, dead: 1 }, { ...healthySagas, stuck: 1 });
    assert.deepEqual(
      criticalAlerts(alerts).map((alert) => alert.id),
      ["dead-letter"],
    );
    assert.equal(alertDay(new Date("2026-12-11T02:59:00Z")), "2026-12-10", "23:59 em Brasília");
    assert.equal(alertDay(new Date("2026-12-11T03:00:00Z")), "2026-12-11", "meia-noite em Brasília");
  });
});

describe("alertas da conciliação entre pagamentos e pedidos", () => {
  const found = (kind: string, orderNumber: string | null) => ({ kind, orderNumber, orderId: `id-${orderNumber}` });

  it("cada tipo de divergência é um alerta crítico, com a contagem e os pedidos", () => {
    const alerts = computeAlerts(healthyQueue, healthySagas, DEFAULT_THRESHOLDS, {
      reconciliation: {
        discrepancies: [
          found("charge_without_order", "DYS-2026-000001"),
          found("charge_without_order", null),
          found("order_without_charge", "DYS-2026-000003"),
          found("charge_stuck", "DYS-2026-000004"),
        ] as never,
      },
    });
    assert.deepEqual(
      alerts.map((a) => [a.id, a.level]),
      [
        ["charge-without-order", "critical"],
        ["order-without-charge", "critical"],
        ["charge-stuck", "critical"],
      ],
    );
    assert.match(alerts[0].title, /2 cobranças aprovadas sem pedido válido/);
    assert.match(alerts[0].detail, /DYS-2026-000001/);
    assert.match(alerts[0].detail, /pedido inexistente/);
    assert.match(alerts[1].title, /1 pedido pago sem cobrança aprovada/);
    assert.match(alerts[2].title, /1 cobrança sem resultado/);
  });

  it("conciliação em dia (ou que ainda não rodou) não alerta", () => {
    assert.deepEqual(
      computeAlerts(healthyQueue, healthySagas, DEFAULT_THRESHOLDS, { reconciliation: { discrepancies: [] } }),
      [],
    );
    assert.deepEqual(computeAlerts(healthyQueue, healthySagas, DEFAULT_THRESHOLDS, { reconciliation: null }), []);
  });
});

describe("formatDuration", () => {
  it("escolhe a unidade pelo tamanho", () => {
    assert.equal(formatDuration(null), "—");
    assert.equal(formatDuration(240), "240 ms");
    assert.equal(formatDuration(3_600), "3,6 s");
    assert.equal(formatDuration(125_000), "2 min");
    assert.equal(formatDuration(7_300_000), "2 h");
  });
});
