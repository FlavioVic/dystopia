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

# Espaço ou linha em branco na ponta (de colar) não é erro: o workflow também tira.
aparar() {
  local valor="$1"
  valor="${valor#"${valor%%[![:space:]]*}"}"
  valor="${valor%"${valor##*[![:space:]]}"}"
  printf %s "$valor"
}

neon="$(aparar "${NEON_OWNER_URL:-}")"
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

fila="$(aparar "${RABBITMQ_URL:-}")"
nome=AWS_RABBITMQ_URL
if [ -z "$fila" ]; then
  erro $nome "falta o secret"
elif [[ "$fila" =~ [[:space:]] ]]; then
  erro $nome "tem espaço ou quebra de linha no meio: foi colado mais de um texto"
elif [[ "$fila" == amqp://* ]]; then
  erro $nome "começa com amqp: use a que começa com amqps (com s), que é cifrada"
elif [[ "$fila" == postgres* ]]; then
  erro $nome "é a string do BANCO, não a da fila"
elif [[ "$fila" == mqtt* || "$fila" == http* ]]; then
  erro $nome "é outro endereço do CloudAMQP: use o AMQP URL"
elif [[ "$fila" != amqps://* ]]; then
  erro $nome "não começa com amqps (tem ${#fila} caracteres): parece só um pedaço, como a senha ou o host"
elif ! [[ "$fila" =~ ^amqps://[^:/@]+:([^@/]+)@[A-Za-z0-9.-]+(:[0-9]+)?(/.*)?$ ]]; then
  erro $nome "começa certo, mas falta usuário, senha ou host"
else
  senha="${BASH_REMATCH[1]}"
  vhost="${BASH_REMATCH[3]:-}"
  if [[ "$senha" =~ ^[*•]+$ ]]; then erro $nome "a senha veio escondida (****)"; fi
  if [ "${#vhost}" -lt 2 ]; then erro $nome "falta o final, a barra e o vhost depois do host"; fi
fi

if [[ "${PULUMI_ACCESS_TOKEN:-}" != pul-* ]]; then
  erro PULUMI_ACCESS_TOKEN "não parece um token do Pulumi (pul-…)"
fi

if [ "$erros" -gt 0 ]; then exit 1; fi
echo "Segredos do ambiente AWS conferidos."
