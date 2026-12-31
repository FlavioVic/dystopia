#!/usr/bin/env bash
# Confere o ambiente depois do `pulumi up`: o que responde é MESMO esta versão?
#
# O `pulumi up` pode terminar verde com o ECS de volta na versão anterior (o
# circuit breaker desfaz sozinho). Por isso a pergunta vai para o site, pelo
# mesmo caminho de um cliente: CloudFront → load balancer → web → banco.
#
#   conferir-no-ar.sh <url> <commit>
set -euo pipefail

url="${1%/}"
esperado="$2"
tentativas="${TENTATIVAS:-40}"
espera="${ESPERA:-15}"

versao=""
for ((i = 1; i <= tentativas; i++)); do
  versao=$(curl -fsS --max-time 10 "$url/api/health" 2>/dev/null | sed -n 's/.*"version":"\([^"]*\)".*/\1/p' || true)
  if [ "$versao" = "$esperado" ]; then break; fi
  if [ "$i" -lt "$tentativas" ]; then sleep "$espera"; fi
done
if [ "$versao" != "$esperado" ]; then
  echo "::error title=Versão errada no ar::esperava ${esperado:0:7}, respondeu '${versao:0:7}'. O ECS pode ter voltado para a anterior: veja os eventos do serviço web."
  exit 1
fi
echo "versão ${versao:0:7} no ar"

# Página que lê o catálogo: passa pelo banco de verdade.
pagina=$(curl -fsS --max-time 30 "$url/produtos")
if ! grep -q '/produto/' <<<"$pagina"; then
  echo "::error title=Catálogo vazio::/produtos abriu sem nenhum produto. No primeiro subir, marque \"popular\"."
  exit 1
fi
echo "catálogo respondendo com produtos"
