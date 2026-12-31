#!/usr/bin/env bash
# Resume an unfinished template with a fake qm. No VM or network is used.
set -euo pipefail
work=$(mktemp -d)
trap 'kill "${serial:-}" 2>/dev/null || true; rm -rf "$work"' EXIT
export work TEMPLATE_WAIT=3 QEMU_RUN=$work PATH=$work/bin:$PATH
mkdir "$work/bin"
cat > "$work/bin/qm" <<'QM'
#!/usr/bin/env bash
echo "$*" >> "$work/calls"
case "$1 $2" in
  config*) printf 'name: debian-agent-template\ndescription: homelab-image-abc\n' ;;
  status*) echo "status: ${power:-running}" ;;
  'guest cmd') [[ $scenario != silent ]] ;;
  'guest exec')
    if [[ $* == *'cloud-init-output.log'* ]]; then echo '{"exitcode":0,"out-data":"apt could not resolve the mirror"}'
    elif [[ $scenario == slow ]]; then echo '{"pid":7}'
    elif [[ $scenario == broken ]]; then echo '{"exitcode":1,"out-data":"status: error"}'
    else echo '{"exitcode":0}'; fi ;;
esac
QM
chmod +x "$work/bin/qm"
python3 - "$work/9001.serial0" <<'PY' &
import socket, sys
with socket.socket(socket.AF_UNIX) as server:
    server.bind(sys.argv[1])
    server.listen()
    while True:
        peer, _ = server.accept()
        peer.sendall(b"\x1b[0mReached the login prompt\r\n")
PY
serial=$!
until [[ -S $work/9001.serial0 ]]; do sleep 0.1; done
prepare() { : > "$work/calls"; scenario=$1 timeout 60 bash images/prepare-template.sh local-lvm 9001 debian https://invalid.test abc; }

prepare good > "$work/out"
grep -Fx 'Created template 9001' "$work/out"
grep -Fx 'template 9001' "$work/calls"
grep -F 'DefaultDeviceTimeoutSec=15min' "$work/calls"
if grep -E '^(stop|destroy)' "$work/calls"; then exit 1; fi

while IFS='|' read -r scenario reason; do
  if prepare "$scenario" > "$work/out" 2> "$work/err"; then exit 1; fi
  grep -F "$reason" "$work/err"
  grep -F 'Reached the login prompt' "$work/err"
  # cloud-init will not install the agent twice on one disk. Start clean.
  grep -Fx 'destroy 9001 --purge' "$work/calls"
  if grep -Fx 'template 9001' "$work/calls"; then exit 1; fi
  if [[ $scenario != silent ]]; then grep -F 'apt could not resolve the mirror' "$work/err"; fi
done <<'CASES'
silent|The guest agent did not respond within 3 seconds.
slow|did not finish within 3 seconds.
broken|cloud-init failed
CASES
if power=stopped prepare silent 2> "$work/err"; then exit 1; fi
grep -F 'The guest stopped before its agent responded' "$work/err"
echo 'Verified bounded template preparation and its failure output'
