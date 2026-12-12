import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { orderStatusEnum } from "@/db/schema";
import {
  ALLOWED_TRANSITIONS,
  canTransition,
  isOrderStatus,
  isTerminalStatus,
  manualNextStatuses,
  manualStatusLock,
  manualTransitionBlock,
  nextStatuses,
  ORDER_STATUSES,
  ORDER_STATUS_LABELS,
  orderStatusClass,
  refundBlock,
  refundReturnsGoods,
  REVENUE_STATUSES,
} from "@/lib/domain/order-status";

describe("status de pedido", () => {
  it("espelha exatamente o enum do banco", () => {
    assert.deepEqual([...ORDER_STATUSES], [...orderStatusEnum.enumValues]);
  });

  it("tem rótulo, cor e transições para todo status", () => {
    for (const status of ORDER_STATUSES) {
      assert.ok(ORDER_STATUS_LABELS[status], `sem rótulo: ${status}`);
      assert.ok(orderStatusClass(status).length > 0);
      assert.ok(Array.isArray(ALLOWED_TRANSITIONS[status]), `sem transições: ${status}`);
    }
  });

  it("reconhece status válido", () => {
    assert.equal(isOrderStatus("paid"), true);
    assert.equal(isOrderStatus("pago"), false);
    assert.equal(isOrderStatus(undefined), false);
  });
});

describe("máquina de estados", () => {
  it("permite o caminho normal da loja", () => {
    assert.equal(canTransition("pending", "paid"), true);
    assert.equal(canTransition("paid", "processing"), true);
    assert.equal(canTransition("processing", "shipped"), true);
    assert.equal(canTransition("shipped", "delivered"), true);
    assert.equal(canTransition("delivered", "refunded"), true);
  });

  it("bloqueia volta no tempo e pulo indevido", () => {
    assert.equal(canTransition("delivered", "pending"), false);
    assert.equal(canTransition("shipped", "paid"), false);
    assert.equal(canTransition("pending", "shipped"), false);
    assert.equal(canTransition("pending", "delivered"), false);
  });

  it("permite cancelar só antes do envio", () => {
    assert.equal(canTransition("pending", "cancelled"), true);
    assert.equal(canTransition("paid", "cancelled"), true);
    assert.equal(canTransition("processing", "cancelled"), true);
    assert.equal(canTransition("shipped", "cancelled"), false);
    assert.equal(canTransition("delivered", "cancelled"), false);
  });

  it("trata cancelado e reembolsado como finais", () => {
    assert.equal(isTerminalStatus("cancelled"), true);
    assert.equal(isTerminalStatus("refunded"), true);
    assert.equal(isTerminalStatus("delivered"), false);
    assert.deepEqual(nextStatuses("cancelled"), []);
  });

  it("receita conta só dinheiro aprovado e não devolvido", () => {
    const revenue = new Set<string>(REVENUE_STATUSES);
    for (const status of ["pending", "cancelled", "refunded"]) {
      assert.equal(revenue.has(status), false, `${status} não é receita`);
    }
    for (const status of ["paid", "processing", "shipped", "delivered"]) {
      assert.equal(revenue.has(status), true, `${status} é receita`);
    }
  });

  it("o painel não muda o status enquanto a saga do pedido ainda pode mexer nele", () => {
    for (const saga of ["running", "compensating"]) {
      assert.match(manualStatusLock("pending", saga) ?? "", /andamento/, `saga ${saga}`);
      assert.match(manualStatusLock("paid", saga) ?? "", /andamento/, `saga ${saga} com pedido pago`);
    }
    for (const [saga, action] of [
      ["halted", /Retome/],
      ["failed", /Desfazer de novo/],
    ] as const) {
      assert.match(manualStatusLock("pending", saga) ?? "", action, `saga ${saga} com pedido pendente`);
      assert.equal(manualStatusLock("paid", saga), null, "pedido já confirmado: a saga não mexe mais no status");
    }
    for (const saga of ["completed", "compensated", null]) {
      assert.equal(manualStatusLock("pending", saga), null, `saga ${saga}`);
    }
  });

  it("nenhum status permite transição para si mesmo (quem trata isso é o serviço)", () => {
    for (const status of ORDER_STATUSES) {
      assert.equal(canTransition(status, status), false, `${status} → ${status}`);
    }
  });
});

describe("estorno pelo painel", () => {
  it("pedido pago não vira reembolsado nem cancelado à mão: só pelo estorno, que devolve o dinheiro", () => {
    for (const from of REVENUE_STATUSES) {
      for (const to of ["refunded", "cancelled"] as const) {
        if (!canTransition(from, to)) continue;
        assert.match(manualTransitionBlock(from, to) ?? "", /Estornar/, `${from} → ${to}`);
      }
      assert.ok(!manualNextStatuses(from).includes("refunded"), `${from}: o select não oferece reembolsado`);
      assert.ok(!manualNextStatuses(from).includes("cancelled"), `${from}: nem cancelado`);
    }
    assert.equal(manualTransitionBlock("paid", "shipped"), null, "o resto do fluxo segue à mão");
    assert.equal(manualTransitionBlock("pending", "cancelled"), null, "pendente sem saga: nada foi cobrado");
    assert.deepEqual(manualNextStatuses("paid"), ["processing", "shipped"]);
  });

  it("com o estorno em andamento (ou parado), o status é dele", () => {
    for (const refund of ["running", "halted"]) {
      assert.match(manualStatusLock("paid", "completed", refund) ?? "", /estorno/i, `estorno ${refund}`);
    }
    assert.equal(manualStatusLock("refunded", "completed", "completed"), null);
    assert.match(manualStatusLock("pending", "halted") ?? "", /Estornar e cancelar/);
  });

  it("estorna pedido pago com o checkout concluído, ou checkout parado depois da cobrança", () => {
    for (const status of REVENUE_STATUSES) {
      assert.equal(refundBlock(status, "completed"), null, `${status} com checkout concluído`);
      assert.equal(refundBlock(status, null), null, `${status} anterior à saga`);
    }
    for (const status of ["pending", "paid"] as const) {
      assert.equal(refundBlock(status, "halted"), null, `checkout parado depois da cobrança, pedido ${status}`);
    }
  });

  it("pedido pago e depois cancelado ou reembolsado à mão (antes do estorno existir): o dinheiro pode não ter voltado", () => {
    assert.equal(refundBlock("cancelled", "completed"), null);
    assert.equal(refundBlock("refunded", "completed"), null);
  });

  it("não estorna o que não foi cobrado nem o que a saga do checkout ainda decide", () => {
    assert.match(refundBlock("pending", "running") ?? "", /andamento/);
    assert.match(refundBlock("pending", "compensating") ?? "", /andamento/);
    assert.match(refundBlock("cancelled", "compensated") ?? "", /desfeito/);
    assert.match(refundBlock("pending", "failed") ?? "", /compensação/);
    assert.match(refundBlock("pending", null) ?? "", /não foi pago/);
    assert.match(refundBlock("cancelled", null) ?? "", /não foi pago/);
  });

  it("a mercadoria volta ao estoque só se não saiu da loja", () => {
    for (const status of ["pending", "paid", "processing"] as const) assert.equal(refundReturnsGoods(status), true);
    for (const status of ["shipped", "delivered", "cancelled", "refunded"] as const) {
      assert.equal(refundReturnsGoods(status), false, status);
    }
  });
});
