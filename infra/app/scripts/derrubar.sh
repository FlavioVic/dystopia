#!/usr/bin/env bash
# Derruba o ambiente e confere que não sobrou nada cobrando.
#
# O CloudFront cria um security group próprio na VPC (CloudFront-VPCOrigins-
# Service-SG), fora do Pulumi, e demora a apagar. Enquanto ele existe a VPC não
# sai. Se for esse o caso: espera, apaga o que sobrou e tenta de novo.
set -euo pipefail

# Um "subir" cortado no meio deixa a stack travada, e o desligamento da noite
# falharia sem ninguém ver. O workflow roda um de cada vez (concurrency), então
# trava aqui é sempre sobra. Sem trava, o comando só reclama.
pulumi cancel --yes >/dev/null 2>&1 || true

if pulumi destroy --yes; then exit 0; fi

echo "O destroy não terminou. Esperando o CloudFront soltar a rede (${ESPERA:-300} s)..."
sleep "${ESPERA:-300}"
sobras=$(aws ec2 describe-security-groups \
  --filters 'Name=group-name,Values=CloudFront-VPCOrigins-Service-SG*' \
  --query 'SecurityGroups[].GroupId' --output text)
for grupo in $sobras; do
  aws ec2 delete-security-group --group-id "$grupo" || true
done
pulumi destroy --yes
