import { useEffect, type RefObject } from "react";

/**
 * Depois de um envio recusado, leva o foco ao primeiro campo com erro (o que
 * tem `aria-invalid="true"`, ver `fieldA11y` no kit; controle que não aceita
 * `aria-invalid`, como um botão, marca `data-invalid`). Sem isso, quem usa
 * teclado ou leitor de tela fica no botão de enviar sem saber o que corrigir.
 * Roda a cada resposta nova da action (o objeto de estado muda a cada envio).
 */
export function useFocusFirstError(formRef: RefObject<HTMLFormElement | null>, state: unknown) {
  useEffect(() => {
    if (!state) return;
    formRef.current?.querySelector<HTMLElement>('[aria-invalid="true"], [data-invalid]')?.focus();
  }, [formRef, state]);
}
