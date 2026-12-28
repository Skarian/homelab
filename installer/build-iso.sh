#!/usr/bin/env bash
set -euo pipefail
version=9.2-1
sha256=4e88fe416df9b527624a175f24c9aa07c714d3332afb1ee3dbf3879573ef2c6c
if [[ $# -lt 1 || $# -gt 2 || ( $# == 2 && $2 != --fixture ) ]]; then
  echo 'Usage: installer/build-iso.sh OUTPUT.iso [--fixture]' >&2
  exit 2
fi
scripts=$(cd "$(dirname "$0")" && pwd -P)
dest=$(cd "$(dirname "$1")" && pwd -P)
out="$dest/$(basename "$1")"
[[ $out == *.iso && ! -e $out && ! -L $out ]] || { echo 'Choose a new .iso file.' >&2; exit 2; }
fixture=0
if [[ ${2:-} == --fixture ]]; then
  grep -q 'iso-test:' "$scripts/src/authorize.sh" || exit 2
  fixture=1
elif [[ -e $scripts/src/test-ca.pem ]] || grep -q 'iso-test:' "$scripts/src/authorize.sh"; then
  echo 'Test sources cannot be used for public media.' >&2
  exit 2
fi
cache=${XDG_CACHE_HOME:-$HOME/.cache}/homelab
iso=proxmox-ve_$version.iso
mkdir -p "$cache"
verify() {
  if command -v sha256sum >/dev/null; then sha256sum "$1"; else shasum -a 256 "$1"; fi |
    grep -q "^$sha256 "
}
if [[ ! -f $cache/$iso ]] || ! verify "$cache/$iso"; then
  curl -fL -o "$cache/$iso" "https://enterprise.proxmox.com/iso/$iso"
  verify "$cache/$iso" || { echo 'Proxmox ISO checksum mismatch.' >&2; exit 1; }
fi
owner=''
if [[ $(uname) == Linux ]]; then owner=$(id -u):$(id -g); fi
if command -v cygpath >/dev/null; then
  export MSYS2_ARG_CONV_EXCL='*'
  cache=$(cygpath -m "$cache")
  dest=$(cygpath -m "$dest")
  scripts=$(cygpath -m "$scripts")
fi
docker run --rm --platform linux/amd64 --cap-add SYS_ADMIN --mount type=volume,destination=/tmp \
  -e DEBIAN_FRONTEND=noninteractive -e FIXTURE="$fixture" -e ISO="$iso" -e OUT="$(basename "$out")" \
  -e OWNER="$owner" \
  -v "$cache:/in:ro" -v "$dest:/out" -v "$scripts/src:/src:ro" \
  debian:trixie-slim@sha256:faa19aad47c2bab02ff384beff2e98af8a452d6a089015a639b502e123d48979 sh -euc '
    apt-get update -qq && apt-get install -qq -y ca-certificates curl diffutils >/dev/null
    curl -fsSLo /usr/share/keyrings/proxmox.gpg https://enterprise.proxmox.com/debian/proxmox-archive-keyring-trixie.gpg
    echo "136673be77aba35dcce385b28737689ad64fd785a797e57897589aed08db6e45  /usr/share/keyrings/proxmox.gpg" | sha256sum -c -
    echo "deb [signed-by=/usr/share/keyrings/proxmox.gpg] https://download.proxmox.com/debian/pve trixie pve-no-subscription" \
      > /etc/apt/sources.list.d/pve.list
    apt-get update -qq && apt-get install -qq -y proxmox-auto-install-assistant xorriso squashfs-tools >/dev/null
    xorriso -osirrox on -indev "/in/$ISO" -report_el_torito cmd \
      -extract /pve-installer.squashfs /tmp/original.squashfs
    unsquashfs -no-progress -d /tmp/installer /tmp/original.squashfs
    install -m 0755 /src/fetch-answer.sh /tmp/installer/usr/bin/proxmox-fetch-answer
    install -m 0755 /src/select-disk.sh /tmp/installer/usr/bin/select-disk
    apt-get install -qq -y jq >/dev/null
    client=/tmp/installer/opt/enroll
    mkdir -p "$client/lib"
    cp /usr/bin/curl /usr/bin/jq /src/authorize.sh /src/endpoint.sh "$client/"
    ldd /usr/bin/curl /usr/bin/jq | sed -n "s/.*=> \(\/[^ ]*\) .*/\1/p" | sort -u |
      while read -r lib; do [ "${lib##*/}" = libc.so.6 ] || cp -L "$lib" "$client/lib/"; done
    bundle=/tmp/installer/etc/ssl/certs/ca-certificates.crt
    test -s "$bundle"
    if [ "$FIXTURE" = 1 ] && [ -f /src/test-ca.pem ]; then cat /src/test-ca.pem >> "$bundle"; fi
    mksquashfs /tmp/installer /tmp/pve-installer.squashfs -noappend -no-progress -comp zstd
    uuid=$(xorriso -indev "/in/$ISO" -report_system_area cmd 2>/dev/null | sed -n "s/^-volume_date uuid //p" | tr -d "\047")
    # Replay the unmodified hybrid boot layout. After the assistant appends
    # its settings the old partition boundaries cannot be replayed safely.
    # Replacing the large SquashFS here also avoids carrying both copies.
    xorriso -indev "/in/$ISO" -outdev "/tmp/$ISO" \
      -map /tmp/pve-installer.squashfs /pve-installer.squashfs \
      -boot_image any replay -volume_date uuid "$uuid"
    # Only the small automated-install configuration is appended in place.
    # The replacement fetcher asks on the console. No live fallback or DHCP URL.
    proxmox-auto-install-assistant prepare-iso "/tmp/$ISO" --fetch-from http --url https://enroll.invalid/answer \
      --tmp /tmp --output "/out/$OUT"

    # Re-read both boot platforms and the contents of the final image.
    xorriso -osirrox on -indev "/out/$OUT" -report_el_torito plain -report_system_area plain \
      -extract /auto-installer-mode.toml /tmp/check-mode.toml \
      -extract /pve-installer.squashfs /tmp/result.squashfs > /tmp/boot-report
    grep -Fq "https://enroll.invalid/answer" /tmp/check-mode.toml
    cat /tmp/boot-report
    grep -Eq "^El Torito boot img .* BIOS +y " /tmp/boot-report
    grep -Eq "^El Torito boot img .* UEFI +y " /tmp/boot-report
    unsquashfs -no-progress -d /tmp/check /tmp/result.squashfs \
      usr/bin/proxmox-fetch-answer usr/bin/select-disk opt/enroll etc/ssl/certs/ca-certificates.crt
    cmp /src/fetch-answer.sh /tmp/check/usr/bin/proxmox-fetch-answer
    cmp /src/select-disk.sh /tmp/check/usr/bin/select-disk
    cmp /src/authorize.sh /tmp/check/opt/enroll/authorize.sh
    cmp /src/endpoint.sh /tmp/check/opt/enroll/endpoint.sh
    cmp "$bundle" /tmp/check/etc/ssl/certs/ca-certificates.crt
    test ! -e /tmp/check/opt/enroll/url
    chmod 600 "/out/$OUT"
    if [ -n "$OWNER" ]; then chown "$OWNER" "/out/$OUT"; fi'
printf 'Installer ready (%s bytes)\n' "$(wc -c < "$out")"
