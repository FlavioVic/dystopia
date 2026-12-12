/**
 * O zod da aplicação: importe o `z` daqui, nunca de "zod" (o ESLint barra).
 *
 * `jitless`: o zod 4 compila os validadores de objeto com `new Function`
 * quando o ambiente deixa, e para saber se deixa ele TESTA um
 * `new Function("")`. A CSP da loja não tem `'unsafe-eval'` (lib/csp.ts), então
 * no navegador o teste falha: o zod engole o erro, mas o navegador registra
 * uma violação de CSP em toda página com formulário validado no cliente
 * (produto, serviços, endereço, variações do admin). Sem o JIT, ele nem tenta e
 * valida do mesmo jeito, só um pouco mais devagar, o que num formulário não se
 * nota. Vale para o servidor também: um jeito só, e o runtime edge recusa eval.
 */
import { z } from "zod";

z.config({ jitless: true });

export { z };
