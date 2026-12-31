#!/usr/bin/env bash
# Confere os segredos do ambiente AWS antes de qualquer coisa (workflow AWS).
#
# O "subir" com "popular" APAGA e recria o banco, e a migração troca a senha
# do papel do app. Com a string da produção colada aqui por engano, a loja de
# verdade perderia os dados. A trava: o banco deste ambiente fica na mesma
# região dele (us-east-2), e o da produção fica em us-east-1 (docs/DEPLOY.md).
#
# Nenhum valor é impresso, só o nome do que está errado.
#
#   AWS_REGION, NEON_OWNER_URL, RABBITMQ_URL, PULUMI_ACCESS_TOKEN no ambiente
set -euo pipefail

erros=0
erro() {
  echo "::error title=$1::$2 (ver docs/AWS.md › 5)"
  erros=$((erros + 1))
}

: "${AWS_REGION:?}"

neon="${NEON_OWNER_URL:-}"
if [ -z "$neon" ]; then
  erro AWS_NEON_OWNER_URL "falta o secret"
elif ! [[ "$neon" =~ ^postgres(ql)?://[^:/@]+:([^@/]+)@([a-z0-9.-]+)/[a-zA-Z0-9_]+(\?.*)?$ ]]; then
  erro AWS_NEON_OWNER_URL "não é uma string do Postgres (postgresql://usuario:senha@host/banco)"
else
  senha="${BASH_REMATCH[2]}"
  host="${BASH_REMATCH[3]}"
  if [[ "$senha" =~ ^\*+$ ]]; then erro AWS_NEON_OWNER_URL "a senha veio escondida (****): use o botão Copy snippet"; fi
  if [[ "$host" == *-pooler.* ]]; then erro AWS_NEON_OWNER_URL "é a string com pooler: desligue Connection pooling"; fi
  if [[ "$host" != *".$AWS_REGION.aws.neon.tech" ]]; then
    erro AWS_NEON_OWNER_URL "o banco não está em $AWS_REGION: pode ser o da PRODUÇÃO. Use o projeto dystopia-aws"
  fi
fi

fila="${RABBITMQ_URL:-}"
if [ -z "$fila" ]; then
  erro AWS_RABBITMQ_URL "falta o secret"
elif ! [[ "$fila" =~ ^amqps://[^:/@]+:[^@/]+@[a-z0-9.-]+(:[0-9]+)?/[^[:space:]]*$ ]]; then
  erro AWS_RABBITMQ_URL "não é uma URL do CloudAMQP (amqps://usuario:senha@host/vhost)"
fi

if [[ "${PULUMI_ACCESS_TOKEN:-}" != pul-* ]]; then
  erro PULUMI_ACCESS_TOKEN "não parece um token do Pulumi (pul-…)"
fi

if [ "$erros" -gt 0 ]; then exit 1; fi
echo "Segredos do ambiente AWS conferidos."
