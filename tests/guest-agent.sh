#!/usr/bin/env bash
# Prepare a platform VM whose guest agent misses the first try of every request.
set -euo pipefail
repo=$(cd "$(dirname "$0")/.." && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir "$work/bin" "$work/missed"
cat > "$work/bin/ssh" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail
input=
[[ $1 == -n ]] && shift || input=true
shift 3
echo "$*" >> "$STATE/calls"
miss() {
  if [[ -n ${SILENT:-} || ! -e $STATE/missed/$1 ]]; then
    touch "$STATE/missed/$1"
    echo "VM 9102 qga command 'guest-ping' failed - got timeout" >&2
    exit "${2:-255}"
  fi
}
case "$*" in
  'qm config 9102') echo 'name: backup' ;;
  'qm status 9102') echo 'status: running' ;;
  'qm guest cmd 9102 ping') ;;
  *cloud-init*) miss cloud-init; if [[ ${CLOUD_INIT:-0} == stuck ]]; then echo '{"pid":7}'; else echo "{\"exitcode\":${CLOUD_INIT:-0},\"out-data\":\"done\"}"; fi ;;
  'homelab-ip backup --with-id') printf 'backup 9102 '; miss address; echo 192.0.2.9 ;;
  *ssh_host_ed25519_key.pub) miss key 0; echo '{"exitcode":0,"out-data":"ssh-ed25519 AAAA\n"}' ;;
  *--pass-stdin*) [[ $input ]]; cat > "$STATE/key"; miss install; echo '{"exitcode":0}' ;;
  *) echo "Unexpected command $*" >&2; exit 9 ;;
esac
STUB
chmod +x "$work/bin/ssh"
export PATH=$work/bin:$PATH STATE=$work HOMELAB_WORKDIR=$work HOMELAB_SSH_CONFIG=$work/config HOMELAB_NODE=node01
export CREDENTIAL_ROTATION=true GUEST_AGENT_PAUSE=0
unset HOMELAB_PRIVATE_LOG LIVE_TEST TRIAL ROLLOUT GITHUB_STEP_SUMMARY HOMELAB_COMMAND
echo '{"backup":9102}' > "$work/platform.json"
: > "$work/config"
bash "$repo/platform/prepare.sh" > "$work/log" 2>&1 || { cat "$work/log"; exit 1; }
[[ $(<"$work/platform/guests.tsv") == 'backup 9102 192.0.2.9' ]]
grep -Fq 'homelab-run' "$work/key"
grep -Fxq 'backup ssh-ed25519 AAAA' "$work/platform/guest_known_hosts"
[[ $(grep -c 'Trying again' "$work/log") == 4 ]]

# A real cloud-init failure is an answer. Never repeat it.
: > "$work/calls"
if CLOUD_INIT=1 bash "$repo/platform/prepare.sh" > "$work/log" 2>&1; then exit 1; fi
grep -Fq 'cloud-init failed (exit 1' "$work/log"
[[ $(grep -c cloud-init "$work/calls") == 1 ]]

# A first boot that never ends gives no exit code. Say what to do about it.
if CLOUD_INIT=stuck bash "$repo/platform/prepare.sh" > "$work/log" 2>&1; then exit 1; fi
grep -Fq 'first boot of backup (VM 9102), which did not finish in 30 minutes. Reboot that VM' "$work/stage"

if SILENT=true GUEST_AGENT_SECONDS=0 bash "$repo/platform/prepare.sh" > "$work/log" 2>&1; then exit 1; fi
grep -Fq 'kept failing to answer' "$work/log"
echo 'A missed guest agent answer is retried'
