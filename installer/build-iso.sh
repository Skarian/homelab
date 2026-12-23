#!/usr/bin/env bash
set -euo pipefail
if [[ ${3:-} == --code ]]; then
  unset USB_TOKEN
else
  : "${USB_TOKEN:?Read the USB password from 1Password before building}"
fi
version=9.2-1
sha256=4e88fe416df9b527624a175f24c9aa07c714d3332afb1ee3dbf3879573ef2c6c
out=$(realpath "$1")
scripts=$(cd "$(dirname "$0")" && pwd)
url=${2:-https://enroll.${DOMAIN:-$(<"$scripts/../config/domain")}/answer}
if [[ ${3:-} == --code && $url != https://*/answer ]]; then
  echo 'Code enrollment requires an HTTPS URL ending in /answer' >&2
  exit 2
fi
cache=${XDG_CACHE_HOME:-$HOME/.cache}/homelab
iso=proxmox-ve_$version.iso
mkdir -p "$cache"
if ! echo "$sha256  $cache/$iso" | sha256sum -c --status; then
  curl -fL -o "$cache/$iso" "https://enterprise.proxmox.com/iso/$iso"
  echo "$sha256  $cache/$iso" | sha256sum -c -
fi
dest=$(dirname "$out")
if command -v cygpath >/dev/null; then
  export MSYS2_ARG_CONV_EXCL='*'
  cache=$(cygpath -m "$cache")
  dest=$(cygpath -m "$dest")
  scripts=$(cygpath -m "$scripts")
fi
docker run --rm --cap-add SYS_ADMIN --mount type=volume,destination=/tmp \
  -e DEBIAN_FRONTEND=noninteractive -e USB_TOKEN -e URL="$url" -e ISO="$iso" -e OUT="$(basename "$out")" \
  -e OWNER="$(id -u):$(id -g)" \
  -v "$cache:/in:ro" -v "$dest:/out" -v "$scripts/src:/src:ro" debian:trixie sh -euc '
    apt-get update -qq && apt-get install -qq -y curl >/dev/null
    curl -fsSLo /usr/share/keyrings/proxmox.gpg https://enterprise.proxmox.com/debian/proxmox-archive-keyring-trixie.gpg
    echo "deb [signed-by=/usr/share/keyrings/proxmox.gpg] http://download.proxmox.com/debian/pve trixie pve-no-subscription" \
      > /etc/apt/sources.list.d/pve.list
    apt-get update -qq && apt-get install -qq -y proxmox-auto-install-assistant xorriso squashfs-tools >/dev/null
    set --
    if [ -n "${USB_TOKEN:-}" ]; then set -- --answer-auth-token "$USB_TOKEN"; fi
    proxmox-auto-install-assistant prepare-iso "/in/$ISO" --fetch-from http --url "$URL" \
      "$@" --tmp /tmp --output "/out/$OUT"
    xorriso -osirrox on -indev "/in/$ISO" -extract /pve-installer.squashfs /tmp/original.squashfs
    unsquashfs -no-progress -d /tmp/installer /tmp/original.squashfs
    mv /tmp/installer/usr/bin/proxmox-fetch-answer /tmp/installer/usr/bin/proxmox-fetch-answer.real
    install -m 0755 /src/fetch-answer.sh /tmp/installer/usr/bin/proxmox-fetch-answer
    install -m 0755 /src/select-disk.sh /tmp/installer/usr/bin/select-disk
    if [ -z "${USB_TOKEN:-}" ]; then
      apt-get install -qq -y jq >/dev/null
      client=/tmp/installer/opt/enroll
      mkdir -p "$client/lib"
      cp /usr/bin/curl /usr/bin/jq /src/authorize.sh "$client/"
      ldd /usr/bin/curl /usr/bin/jq | sed -n "s/.*=> \(\/[^ ]*\) .*/\1/p" | sort -u |
        while read -r lib; do [ "${lib##*/}" = libc.so.6 ] || cp -L "$lib" "$client/lib/"; done
      echo "${URL%/answer}" > "$client/url"
      bundle=/tmp/installer/etc/ssl/certs/ca-certificates.crt
      test -s "$bundle"
      if [ -f /src/test-ca.pem ]; then cat /src/test-ca.pem >> "$bundle"; fi
    fi
    mksquashfs /tmp/installer /tmp/pve-installer.squashfs -noappend -no-progress -comp zstd
    uuid=$(xorriso -indev "/in/$ISO" -report_system_area cmd 2>/dev/null | sed -n "s/^-volume_date uuid //p" | tr -d "\047")
    xorriso -boot_image any keep -volume_date uuid "$uuid" -dev "/out/$OUT" \
      -map /tmp/pve-installer.squashfs /pve-installer.squashfs
    chmod 600 "/out/$OUT"
    chown "$OWNER" "/out/$OUT"'
stat -c 'Installer ready: %s bytes, mode %a, owner %u:%g' "$out"
