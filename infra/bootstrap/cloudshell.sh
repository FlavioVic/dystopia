#!/usr/bin/env bash
# Sobe a base do ambiente AWS (infra/bootstrap) pelo AWS CloudShell, o
# terminal que já vem no console da AWS. Roda UMA vez (docs/AWS.md › 4).
#
# Por que daqui: o CloudShell já está logado na conta, então não é preciso
# criar access key nenhuma. O único segredo pedido é o token do Pulumi, lido
# sem aparecer na tela e apagado no fim.
#
#   git clone --depth 1 https://github.com/FlavioVic/dystopia /tmp/dystopia
#   bash /tmp/dystopia/infra/bootstrap/cloudshell.sh
set -euo pipefail

pasta="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
infra="$(dirname "$pasta")"
stack="aws"

for programa in aws node npm curl; do
  command -v "$programa" >/dev/null || { echo "falta o $programa neste terminal" >&2; exit 1; }
done

regiao=$(sed -n 's/^ *value: *\(us-[a-z]*-[0-9]\).*/\1/p' "$pasta/Pulumi.yaml")
conta=$(aws sts get-caller-identity --query Account --output text)
echo "Conta AWS $conta, região $regiao."

# Tudo em /tmp: a pasta pessoal do CloudShell tem só 1 GB, e assim nada (nem
# o token) sobra para a próxima sessão.
export PULUMI_HOME=/tmp/pulumi-home
export PULUMI_SKIP_UPDATE_CHECK=true
# O CloudShell tem pouca memória. A checagem de tipos já rodou na CI.
export PULUMI_NODEJS_TRANSPILE_ONLY=true
trap 'rm -f "$PULUMI_HOME/credentials.json"; unset PULUMI_ACCESS_TOKEN' EXIT

# A CLI da mesma versão do SDK, conferida pelo hash publicado com ela.
versao=$(node -p "require('$infra/package.json').dependencies['@pulumi/pulumi']")
if [ ! -x /tmp/pulumi/pulumi ]; then
  echo "Baixando o Pulumi $versao..."
  origem="https://github.com/pulumi/pulumi/releases/download/v$versao"
  arquivo="pulumi-v$versao-linux-x64.tar.gz"
  cd /tmp
  curl -fsSLO "$origem/$arquivo"
  curl -fsSL "$origem/pulumi-$versao-checksums.txt" | grep " $arquivo\$" | sha256sum --check --quiet
  tar xzf "$arquivo"
  rm "$arquivo"
fi
export PATH="/tmp/pulumi:$PATH"

echo "Instalando as dependências..."
(cd "$infra" && npm ci --no-audit --no-fund --loglevel=error --cache /tmp/npm-cache)

if [ -z "${PULUMI_ACCESS_TOKEN:-}" ]; then
  echo
  read -rsp "Cole o token do Pulumi e aperte Enter (ele não aparece): " PULUMI_ACCESS_TOKEN
  echo
  export PULUMI_ACCESS_TOKEN
fi
echo "Pulumi: $(pulumi whoami)"

cd "$pasta"
pulumi stack select "$stack" --create
# Rodando de novo: recupera a configuração da última vez (o e-mail dos alertas).
# Sem isto, um Enter no e-mail apagaria a inscrição e o alerta de gasto.
pulumi config refresh --force >/dev/null 2>&1 || true
if ! pulumi config get budgetEmail >/dev/null 2>&1; then
  read -rp "E-mail para o alerta de gasto (Enter para pular): " email
  if [ -n "$email" ]; then pulumi config set budgetEmail "$email"; fi
fi

# Mostra o que vai criar e pede confirmação antes.
pulumi up

echo
echo "Base pronta. No GitHub (Settings → Secrets and variables → Actions → Variables):"
echo "  AWS_ROLE_ARN = $(pulumi stack output deployRoleArn)"
