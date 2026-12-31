import { DEMO_ACCOUNT_EMAIL, DEMO_ACCOUNT_PASSWORD } from "@/lib/site";

/**
 * Conta demo à vista na tela de entrar, para quem veio testar a loja. Só
 * mostra: a pessoa digita (ou copia, o `select-all` marca o valor inteiro no
 * clique). Nada é preenchido sozinho, e o login segue as mesmas regras.
 */
export function DemoLogin({ simulationEnabled }: { simulationEnabled: boolean }) {
  return (
    <section aria-labelledby="conta-demo" className="dys-frame mt-7 p-5">
      <h2 id="conta-demo" className="label text-foreground">
        Conta de demonstração
      </h2>
      <dl className="mt-3 grid grid-cols-[auto_1fr] items-baseline gap-x-4 gap-y-1.5 text-sm">
        <dt className="text-foreground-muted">E-mail</dt>
        <dd className="min-w-0 select-all break-all font-mono text-foreground">{DEMO_ACCOUNT_EMAIL}</dd>
        <dt className="text-foreground-muted">Senha</dt>
        <dd className="min-w-0 select-all break-all font-mono text-foreground">{DEMO_ACCOUNT_PASSWORD}</dd>
      </dl>
      <p className="mt-3 text-xs leading-relaxed text-foreground-muted">
        Qualquer visitante entra nela, e nada é cobrado.
        {simulationEnabled
          ? " No checkout, o modo demonstração deixa recusar o pagamento para ver o pedido ser desfeito."
          : null}
      </p>
    </section>
  );
}
