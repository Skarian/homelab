#!/usr/bin/env bash
set -Eeuo pipefail
trap 'printf "PBS rehearsal line %s exit %s pipeline [%s]\n" "$LINENO" "$?" "${PIPESTATUS[*]}" >&2' ERR
umask 077
[[ -e /.dockerenv && $PWD == /fixture ]]
phase=${1:?}
prefix=${2:-}
root=/fixture/objects
export RCLONE_CONFIG=/tmp/rclone.conf
clean() {
  [[ $prefix =~ ^homelab-pbs-[0-9]+-[0-9]+-[a-f0-9]{32}$ && $root == "gdrive:$prefix" ]]
  [[ $(rclone cat "$root/owner") == "$prefix" ]] || { echo 'Refusing cleanup without the matching owner marker' >&2; exit 1; }
  local children
  children=$(rclone lsjson "$root")
  jq -e '
    all(.[]; (.Name == "owner" and (.IsDir | not)) or (.Name == "rehearsal" and .IsDir)) and
    ([.[].Name] | length == (unique | length))' <<< "$children" >/dev/null ||
    { echo 'Refusing cleanup with duplicate or unrelated Drive entries' >&2; exit 1; }
  # Drive can refuse recursive folder deletion with appNotAuthorizedToChild.
  # Delete individual files first and leave the ownership marker until last.
  if jq -e 'any(.[]; .Name=="rehearsal")' <<< "$children" >/dev/null; then
    rclone delete "$root/rehearsal" --rmdirs --drive-use-trash=false
    rclone rmdir "$root/rehearsal" --drive-use-trash=false
  fi
  [[ $(rclone lsf "$root") == owner && $(rclone cat "$root/owner") == "$prefix" ]] ||
    { echo 'Unexpected contents or changed owner after deleting rehearsal data' >&2; exit 1; }
  rclone deletefile "$root/owner" --drive-use-trash=false
  rclone rmdir "$root" --drive-use-trash=false
  local status=0
  rclone lsf "$root" >/dev/null 2>/tmp/removed || status=$?
  [[ $status == 3 ]] || { echo "Unable to verify removal of the test directory (rclone exit $status)" >&2; cat /tmp/removed >&2; exit 1; }
  echo 'Removed disposable Drive objects'
}
if [[ $phase == check-cleanup ]]; then
  printf '[gdrive]\ntype = alias\nremote = /tmp/fake\n' > "$RCLONE_CONFIG"
  prefix=homelab-pbs-1-1-$(openssl rand -hex 16)
  root=gdrive:$prefix
  dir=/tmp/fake/$prefix
  mkdir -p "$dir/rehearsal/.chunks/abcd"
  touch "$dir/rehearsal/.chunks/abcd/data" /tmp/fake/unrelated
  echo wrong > "$dir/owner"
  config=$(<"$RCLONE_CONFIG")
  if bash /test/rehearse.sh clean "$prefix" <<<"$config" 2>/tmp/cleanup-error; then exit 1; fi
  grep -Fq 'matching owner marker' /tmp/cleanup-error
  touch "$dir/foreign"
  printf %s "$prefix" > "$dir/owner"
  if bash /test/rehearse.sh clean "$prefix" <<<"$config" 2>/tmp/cleanup-error; then exit 1; fi
  grep -Fq 'duplicate or unrelated Drive entries' /tmp/cleanup-error
  [[ -e $dir/rehearsal/.chunks/abcd/data ]]
  rm "$dir/foreign"
  clean
  [[ ! -e $dir && -e /tmp/fake/unrelated ]]
  exit
fi
if [[ $phase == staging-clean ]]; then
  [[ $prefix =~ ^homelab-pbs-[1-9][0-9]*-[1-9][0-9]*-$ ]]
  cat > "$RCLONE_CONFIG"
  bash /test/staging/storage.sh
  rclone lsf --dirs-only gdrive: > /tmp/directories
  mapfile -t found < <(sed -nE "s|^($prefix[0-9a-f]{32})/$|\1|p" /tmp/directories)
  if (( ${#found[@]} == 0 )); then echo "No staging data left for $prefix"; exit 0; fi
  (( ${#found[@]} == 1 )) || { echo 'Ambiguous staging directory' >&2; exit 1; }
  prefix=${found[0]}
  root=gdrive:$prefix
  clean
  exit
fi
if [[ -n $prefix ]]; then
  [[ $prefix =~ ^homelab-pbs-[0-9]+-[0-9]+-[a-f0-9]{32}$ ]]
  cat > "$RCLONE_CONFIG"
  [[ -s $RCLONE_CONFIG ]]
  root=gdrive:$prefix
  if [[ ${STAGING_CHECK:-} == true ]]; then bash /test/staging/storage.sh; fi
  export RCLONE_DRIVE_USE_TRASH=false
  if [[ $phase == seed ]]; then
    echo 'Deletes in this disposable prefix bypass Drive trash'
    rclone about gdrive: --json | jq -e '.free > 4294967296' >/dev/null ||
      { echo 'Cannot confirm more than 4 GiB free on Drive for the rehearsal' >&2; exit 1; }
    printf %s "$prefix" | rclone rcat "$root/owner" --immutable
  fi
  if [[ $phase == clean ]]; then
    clean
    exit
  fi
  [[ $(rclone cat "$root/owner") == "$prefix" ]] || { echo 'The Drive rehearsal owner marker is missing or incorrect' >&2; exit 1; }
else
  : > "$RCLONE_CONFIG"
fi
[[ $phase == seed || $phase == recover ]]

fingerprint() { openssl x509 -in "$1" -fingerprint -sha256 -noout | cut -d= -f2; }
wait_for_service() {
  local name=$1 pid=$2 message status=0 last=
  shift 2
  until message=$(curl -sS "$@" -o /dev/null 2>&1); do
    if [[ $message != "$last" ]]; then echo "Waiting for $name. $message" >&2; last=$message; fi
    if ! kill -0 "$pid" 2>/dev/null; then
      wait "$pid" || status=$?
      echo "$name exited before readiness (exit $status)" >&2
      return "$((status ? status : 1))"
    fi
    sleep 1
  done
}
start_bridge() {
  rclone serve s3 "$root" --addr 127.0.0.1:9443 --auth-key "fixture,$secret" \
    --cert /tmp/s3.pem --key /tmp/s3.key --vfs-cache-mode off --log-file /tmp/s3.log &
  bridge=$!
  wait_for_service 'rclone S3 bridge' "$bridge" --cacert /tmp/s3.pem https://127.0.0.1:9443/
}
cold_gc() {
  kill "$bridge"
  wait "$bridge" || echo "S3 bridge exited $? after the requested stop" >&2
  start_bridge
  proxmox-backup-manager garbage-collection start rehearsal
}
measure() {
  local usage
  usage=$(rclone size "$root/rehearsal" --json)
  bytes=$(jq -er .bytes <<<"$usage")
  echo "$1 retained $bytes bytes in $(jq -er .count <<<"$usage") objects"
}
issue() {
  proxmox-backup-manager user generate-token root@pam "$1" | sed '1s/^[^{]*//' | jq -er .value > "/tmp/$1"
  proxmox-backup-manager acl update "/datastore/rehearsal${3:-}" "$2" --auth-id "root@pam!$1"
}
client() {
  local id=$1
  shift
  PBS_PASSWORD_FILE="/tmp/$id" PBS_REPOSITORY="root@pam!$id@127.0.0.1:rehearsal" proxmox-backup-client "$@"
}
backup() {
  local day=$1
  sha256sum /tmp/disk /tmp/vm.conf > "$node-$day"
  client "$node" backup drive-scsi0.img:/tmp/disk qemu-server.conf:/tmp/vm.conf \
    --backup-type vm --backup-id 101 --ns "$node" --keyfile key --backup-time "$(date -u -d "$day" +%s)"
}
points() {
  client "$1" snapshot list --ns "$2" --output-format json |
    jq -er '.[] | select(.["backup-type"] == "vm" and .["backup-id"] == "101") |
      "vm/101/" + (.["backup-time"] | todateiso8601)' | sort
}
refuse() {
  if client "$@" >/dev/null 2>/tmp/denial; then echo "Unexpected access for $1" >&2; exit 1; fi
  grep -Ei 'permission|forbidden|access denied' /tmp/denial || { cat /tmp/denial >&2; exit 1; }
}
interrupt_backup() {
  local pid status=0
  PBS_PASSWORD_FILE=/tmp/first PBS_REPOSITORY='root@pam!first@127.0.0.1:rehearsal' \
    proxmox-backup-client backup drive-scsi0.img:/tmp/disk --backup-type vm --backup-id 101 \
    --ns first --keyfile key --rate 2MiB --backup-time "$(date -u -d 2025-01-01 +%s)" &
  pid=$!
  until rclone size "$root/rehearsal" --json | jq -e '.bytes >= 4194304' >/dev/null; do
    kill -0 "$pid"
    sleep 1
  done
  kill -KILL "$pid"
  wait "$pid" || status=$?
  [[ $status == 137 ]]
  while proxmox-backup-manager task list --output-format json | jq -e 'any(.worker_type == "backup")' >/dev/null; do
    sleep 1
  done
  client first snapshot list --ns first --output-format json | jq -e 'length == 0' >/dev/null
  echo 'The interrupted upload left no complete snapshot. Retrying the same point.'
}
monitor_cache() {
  local used peak=0
  while true; do
    used=$(df -B1 --output=used /srv/cache | tail -1)
    if (( used > peak )); then peak=$used; echo "$peak" > /tmp/peak; fi
    sleep 0.5
  done
}

monitor_cache &
monitor=$!
if [[ $phase == seed ]]; then
  rclone mkdir "$root/rehearsal"
  proxmox-backup-client key create key --kdf none
fi
secret=$(openssl rand -hex 24)
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=localhost -addext subjectAltName=IP:127.0.0.1 \
  -keyout /tmp/s3.key -out /tmp/s3.pem
start_bridge
umask 022
install -d -o backup -g backup -m 0755 /run/proxmox-backup /var/lib/proxmox-backup
install -d -o backup -g backup -m 0750 /dev/shm/pbs
ln -s /dev/shm/pbs /run/proxmox-backup/shmem
bin=/usr/lib/x86_64-linux-gnu/proxmox-backup
"$bin/proxmox-backup-api" >/tmp/api.log 2>&1 &
api=$!
until [[ -s /etc/proxmox-backup/proxy.pem ]]; do
  if ! kill -0 "$api" 2>/dev/null; then
    status=0
    wait "$api" || status=$?
    # Keep the daemon log private when using real providers.
    echo "PBS API exited before certificate creation (status $status)" >&2
    if grep -Fq 'string too long' /tmp/api.log && grep -Fq 'maxsize=64' /tmp/api.log; then
      echo 'Check the container hostname and DNS search suffix against the 64-byte certificate name limit' >&2
    fi
    exit 1
  fi
  sleep 1
done
if [[ -f /run/staging/host ]]; then bash /test/staging/login.sh certificate; fi
runuser -u backup -- "$bin/proxmox-backup-proxy" >/tmp/proxy.log 2>&1 &
proxy=$!
wait_for_service 'PBS proxy' "$proxy" -kf https://127.0.0.1:8007/
export PBS_FINGERPRINT
PBS_FINGERPRINT=$(fingerprint /etc/proxmox-backup/proxy.pem)
proxmox-backup-manager s3 endpoint create fixture --access-key fixture --secret-key "$secret" \
  --endpoint 127.0.0.1 --port 9443 --path-style true --region us-east-1 --fingerprint "$(fingerprint /tmp/s3.pem)"
reuse=()
if [[ $phase == recover ]]; then reuse=(--reuse-datastore true --overwrite-in-use true); fi
cutoff_minutes=1
proxmox-backup-manager datastore create rehearsal /srv/cache --backend type=s3,client=fixture,bucket=rehearsal \
  --tuning "gc-atime-cutoff=$cutoff_minutes" "${reuse[@]}"
umask 077
issue coordinator DatastoreAdmin
for node in first second; do
  if [[ $phase == seed ]]; then client coordinator namespace create "$node"; fi
  issue "$node" DatastoreBackup "/$node"
done

if [[ ${3:-} == vm ]]; then
  if [[ -f /run/staging/host ]]; then bash /test/staging/login.sh account; fi
  printf '%s\n' "$PBS_FINGERPRINT" > /tmp/fingerprint
  touch /tmp/ready
  until [[ -e /tmp/finish ]]; do
    kill -0 "$bridge" "$api" "$proxy"
    sleep 2
  done
  cold_gc
  measure "Native VM $phase"
elif [[ $phase == seed ]]; then
  for node in first second; do
    dd if=/dev/urandom of=/tmp/disk bs=1M count=160 status=none
    echo "name: $node" > /tmp/vm.conf
    if [[ $node == first ]]; then interrupt_backup; fi
    backup 2025-01-01
    dd if=/dev/urandom of=/tmp/disk bs=1M count=4 seek=0 conv=notrunc status=none
    backup 2025-01-02
    measure "$node initial"
    baseline=$bytes
    backup 2025-02-01
    measure "$node unchanged"
    (( bytes >= baseline && bytes - baseline < 160 * 1024 * 1024 / 100 ))
    baseline=$bytes
    churn=4
    if [[ $node == second ]]; then churn=40; fi
    for day in 01 12 13 14; do
      dd if=/dev/urandom of=/tmp/disk bs=1M count="$churn" seek=8 conv=notrunc status=none
      echo "name: $node-$day" > /tmp/vm.conf
      backup "2025-03-$day"
    done
    measure "$node changed"
    (( bytes - baseline >= 4 * churn * 1024 * 1024 && bytes - baseline < (4 * churn + 8) * 1024 * 1024 ))
  done
  refuse second restore vm/101/2025-01-01T00:00:00Z qemu-server.conf - --ns first --keyfile key
  refuse first snapshot forget vm/101/2025-01-01T00:00:00Z --ns first
  cold_gc
  before=$bytes
  eligible=$((SECONDS + cutoff_minutes * 60 + 1))
  for node in first second; do
    client coordinator prune vm/101 --ns "$node" --keep-daily 3 --keep-weekly 1 --keep-monthly 1
    points "$node" "$node" > "$node.points"
    printf 'vm/101/2025-%sT00:00:00Z\n' 02-01 03-01 03-12 03-13 03-14 | cmp - "$node.points"
  done
  if (( SECONDS < eligible )); then sleep "$((eligible - SECONDS))"; fi
  cold_gc
  measure 'Pruned'
  echo "Reclaimed $((before - bytes)) bytes"
  (( before - bytes >= 2 * 4 * 1024 * 1024 ))
else
  for node in first second; do
    points "$node" "$node" | cmp - "$node.points"
    while read -r snapshot; do
      day=${snapshot#vm/101/}
      {
        for part in drive-scsi0.img qemu-server.conf; do
          client "$node" restore "$snapshot" "$part" - --ns "$node" --keyfile key | sha256sum | cut -d' ' -f1
        done
      } | cmp - <(cut -d' ' -f1 "$node-${day%%T*}")
      echo "Verified cold restore of $node $snapshot"
    done < "$node.points"
  done
  cold_gc
  measure 'Cold recovery'
fi
proxmox-backup-manager verify rehearsal --ignore-verified false
if [[ -n $prefix ]]; then
  rclone lsf -R --files-only "$root/rehearsal" | sort | uniq -d > /tmp/duplicates
  [[ ! -s /tmp/duplicates ]] || { echo 'Duplicate keys in the Drive datastore' >&2; exit 1; }
fi
kill "$monitor"
echo "$phase sampled peak PBS cache $(cat /tmp/peak) bytes"
