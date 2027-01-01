/**
 * O ambiente AWS está de pé agora? Ele só liga para demonstração e ganha um
 * endereço novo da CloudFront a cada subida, então o workflow AWS publica o
 * endereço num release do repositório e a página /aws lê de lá.
 */
const ADDRESS_FILE = "https://github.com/FlavioVic/dystopia/releases/download/aws/endereco.txt";

/** O arquivo vem de fora do deploy: só vale um endereço da própria CloudFront. */
export function parseAwsAddress(text: string): string | null {
  const address = text.trim();
  return /^https:\/\/[a-z0-9]+\.cloudfront\.net$/.test(address) ? address : null;
}

/** O endereço, se a loja responde nele agora; `null` com o ambiente desligado. */
export async function getLiveAwsAddress(): Promise<string | null> {
  try {
    const signal = AbortSignal.timeout(3_000);
    const file = await fetch(ADDRESS_FILE, { signal, next: { revalidate: 60 } });
    const address = file.ok ? parseAwsAddress(await file.text()) : null;
    if (!address) return null;
    // Sem cache: quando a busca falha, o Next segue servindo a última resposta
    // boa, e a página diria "no ar" com o ambiente já derrubado.
    const health = await fetch(`${address}/api/health`, { signal, cache: "no-store" });
    return health.ok ? address : null;
  } catch {
    // Derrubado, o endereço deixa de existir: é o estado normal daqui.
    return null;
  }
}
