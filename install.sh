#!/usr/bin/env bash
# Lépcsőfok Lite telepítő / frissítő — Raspberry Pi (arm64/armv7) és bármilyen Linux Dockerrel.
#   curl -fsSL https://raw.githubusercontent.com/mykrem/lepcsofok-lite/main/install.sh | bash
# A HTTPS-t (passkey-hez kell) a cloudflared tunnel adja: irányítsd a http://localhost:3000-ra.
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

download_tar() {
  say "Letöltés (tar): $DIR"
  mkdir -p "$DIR"
  curl -fsSL "${REPO%.git}/archive/refs/heads/$BRANCH.tar.gz" | tar -xz --strip-components=1 -C "$DIR"
}
if [ -d "$DIR/.git" ]; then
  say "Frissítés: $DIR"
  # a kód a GitHub-verzióra áll; a .env és az adatok (Docker volume) nem változnak
  git -C "$DIR" fetch --depth 1 origin "$BRANCH"
  git -C "$DIR" reset --hard FETCH_HEAD
elif [ -d "$DIR" ] && [ -n "$(ls -A "$DIR" 2>/dev/null)" ]; then
  download_tar   # meglévő, nem git-es mappa: a fájlok felülíródnak, a .env marad
elif command -v git >/dev/null; then
  say "Letöltés: $REPO → $DIR"
  git clone --depth 1 -b "$BRANCH" "$REPO" "$DIR"
else
  download_tar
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
# régi (Caddy-s) telepítés maradványainak leállítása
$DOCKER compose down --remove-orphans >/dev/null 2>&1 || true

say "Build és indítás (első alkalommal a Pi-n pár percig tarthat)…"
$DOCKER compose up -d --build --remove-orphans

APP_PORT="$(grep '^PORT=' .env | cut -d= -f2- || echo 3000)"
IP="$(hostname -I 2>/dev/null | awk '{print $1}')"
echo
VER=""
for i in 1 2 3 4 5 6 7 8 9 10; do
  VER="$(curl -fsS "http://localhost:${APP_PORT}/api/version" 2>/dev/null | grep -o '[0-9a-f]\{8\}' | head -1)" && [ -n "$VER" ] && break
  sleep 2
done
say "Kész! 🎉  Futó verzió: ${VER:-ismeretlen} (a Beállítások alján is látszik)"
echo "   Helyben: http://localhost:${APP_PORT}"
echo "   Hálózaton: http://${IP:-<pi-ip>}:${APP_PORT}"
echo
echo "   🔒 A passkey-hez HTTPS kell: a cloudflared tunnel ingress-e mutasson ide:"
echo "      service: http://localhost:${APP_PORT}"
echo "   majd nyisd meg a tunnel domainjét (https://...)."
