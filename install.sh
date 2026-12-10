#!/usr/bin/env bash
# Lépcsőfok Lite telepítő / frissítő — Raspberry Pi (arm64/armv7) és bármilyen Linux Dockerrel.
#   curl -fsSL https://raw.githubusercontent.com/mykrem/lepcsofok-lite/main/install.sh | bash
# Saját domainnel (automatikus HTTPS):
#   curl -fsSL https://raw.githubusercontent.com/mykrem/lepcsofok-lite/main/install.sh | DOMAIN=angol.example.com bash
set -euo pipefail

REPO="${REPO:-https://github.com/mykrem/lepcsofok-lite.git}"
DIR="${DIR:-$HOME/lepcsofok-lite}"
BRANCH="${BRANCH:-main}"

say() { printf '\033[1;34m==>\033[0m %s\n' "$*"; }
SUDO=""; [ "$(id -u)" -ne 0 ] && command -v sudo >/dev/null && SUDO="sudo"

if ! command -v docker >/dev/null; then
  say "Docker nincs telepítve, telepítem (get.docker.com)…"
  curl -fsSL https://get.docker.com | $SUDO sh
  $SUDO usermod -aG docker "$USER" 2>/dev/null || true
fi
DOCKER="docker"
docker info >/dev/null 2>&1 || DOCKER="$SUDO docker"
if ! $DOCKER compose version >/dev/null 2>&1; then
  say "Docker Compose plugin telepítése…"
  $SUDO apt-get update -y && $SUDO apt-get install -y docker-compose-plugin
fi

if [ -d "$DIR/.git" ]; then
  say "Frissítés: $DIR"
  git -C "$DIR" pull --ff-only
elif command -v git >/dev/null; then
  say "Letöltés: $REPO → $DIR"
  git clone --depth 1 -b "$BRANCH" "$REPO" "$DIR"
else
  say "Letöltés (tar): $DIR"
  mkdir -p "$DIR"
  curl -fsSL "${REPO%.git}/archive/refs/heads/$BRANCH.tar.gz" | tar -xz --strip-components=1 -C "$DIR"
fi
cd "$DIR"

if [ ! -f .env ]; then
  cp .env.example .env
  say ".env létrehozva"
fi
set_env() { # kulcs érték
  if grep -q "^$1=" .env; then sed -i "s|^$1=.*|$1=$2|" .env; else echo "$1=$2" >> .env; fi
}
[ -n "${PORT:-}" ] && set_env PORT "$PORT"
if [ -n "${DOMAIN:-}" ]; then
  set_env DOMAIN "$DOMAIN"
  set_env ORIGIN "https://$DOMAIN"
fi
CUR_DOMAIN="$(grep '^DOMAIN=' .env | cut -d= -f2- || true)"

PROFILE=""
[ -n "$CUR_DOMAIN" ] && PROFILE="--profile https"

say "Build és indítás (első alkalommal a Pi-n pár percig tarthat)…"
$DOCKER compose $PROFILE up -d --build

APP_PORT="$(grep '^PORT=' .env | cut -d= -f2- || echo 3000)"
IP="$(hostname -I 2>/dev/null | awk '{print $1}')"
echo
say "Kész! 🎉"
if [ -n "$CUR_DOMAIN" ]; then
  echo "   Nyisd meg: https://$CUR_DOMAIN"
else
  echo "   Helyben: http://localhost:${APP_PORT}"
  echo "   Hálózaton: http://${IP:-<pi-ip>}:${APP_PORT}"
  echo
  echo "   ⚠️  A passkey-hez HTTPS + domain kell (kivéve localhost)."
  echo "   Legegyszerűbb: Tailscale →  sudo tailscale serve --bg ${APP_PORT}"
  echo "   vagy saját domain:  curl -fsSL https://raw.githubusercontent.com/mykrem/lepcsofok-lite/main/install.sh | DOMAIN=angol.example.com bash"
fi
