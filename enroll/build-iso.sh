#!/usr/bin/env bash
# Build the reusable installer image from the pinned Proxmox VE ISO. The image holds the
# enrollment URL and USB_TOKEN (a revocable bearer credential), so keep it private.
# Usage: USB_TOKEN=... build-iso.sh OUTPUT.iso [ANSWER_URL]
set -euo pipefail
version=9.2-1
sha256=4e88fe416df9b527624a175f24c9aa07c714d3332afb1ee3dbf3879573ef2c6c
out=$(realpath "$1")
url=${2:-https://enroll.skaria.cloud/answer}
cache=${XDG_CACHE_HOME:-$HOME/.cache}/homelab
iso=proxmox-ve_$version.iso
mkdir -p "$cache"
if ! echo "$sha256  $cache/$iso" | sha256sum -c --status; then
  curl -fL -o "$cache/$iso" "https://enterprise.proxmox.com/iso/$iso"
  echo "$sha256  $cache/$iso" | sha256sum -c -
fi
docker run --rm -e DEBIAN_FRONTEND=noninteractive -e USB_TOKEN -e URL="$url" -e ISO="$iso" -e OUT="$(basename "$out")" \
  -v "$cache:/in:ro" -v "$(dirname "$out"):/out" debian:trixie sh -euc '
    apt-get update -qq && apt-get install -qq -y curl >/dev/null
    curl -fsSLo /usr/share/keyrings/proxmox.gpg https://enterprise.proxmox.com/debian/proxmox-archive-keyring-trixie.gpg
    echo "deb [signed-by=/usr/share/keyrings/proxmox.gpg] http://download.proxmox.com/debian/pve trixie pve-no-subscription" \
      > /etc/apt/sources.list.d/pve.list
    apt-get update -qq && apt-get install -qq -y proxmox-auto-install-assistant xorriso >/dev/null
    proxmox-auto-install-assistant prepare-iso "/in/$ISO" --fetch-from http --url "$URL" \
      --answer-auth-token "$USB_TOKEN" --tmp /tmp --output "/out/$OUT"'
