#!/usr/bin/env bash
# Run only on the disposable Linux runner, after installing the packed bundle.
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
bin=$(mktemp -d)
cp "$(command -v gh)" "$(command -v op)" "$1" "$bin/"
curl -fsSL --retry 3 https://pkgs.tailscale.com/stable/debian/pool/tailscale_1.106.6_amd64.deb -o "$bin/tailscale.deb"
echo "b6be8819e3c19ce4eaa9abb0e65a7bf4bd795087232f03499fb1320b09492603  $bin/tailscale.deb" | sha256sum -c -
dpkg-deb -x "$bin/tailscale.deb" "$bin/package"
cp "$bin/package/usr/bin/tailscale" "$bin/"
chmod 755 "$bin"
hosts=(api.github.com api.tailscale.com acme-v02.api.letsencrypt.org oauth2.googleapis.com www.googleapis.com enroll.example.test)
args=()
for host in "${hosts[@]}"; do args+=(--add-host "$host:127.0.0.1"); done
# No checkout credentials, user profiles, host sockets, or routes off loopback.
# Keep 443 so the released JS, TLS verification and gh work unmodified.
docker run --rm --network none --read-only --user node --cap-drop ALL \
  --security-opt no-new-privileges --sysctl net.ipv4.ip_unprivileged_port_start=0 \
  --tmpfs /tmp:rw,exec,nosuid,mode=1777 --env HOME=/tmp "${args[@]}" \
  -v "$bin:/tools:ro" -v "$RUNNER_TEMP/global:/installed:ro" \
  -v "$PWD/cli:/src/cli:ro" -v "$PWD/.github/workflows:/src/.github/workflows:ro" \
  -w /src/cli node:24-bookworm@sha256:94e2ee3f505eff24c7ce2b866a6df9285f9652c42c9beefd1070ec3effc13e1f \
  node test/rehearsal/onboarding.mjs "${hosts[@]}"
