# Both the PR rehearsal and the live installer use these operations.
# Only the two-host fixture creates a second point and proves bitmap reuse.
umask 077
trial_seed() {
  [[ $(node hostname -s) == "$TEST_HOST" && $(node systemd-detect-virt) =~ ^(qemu|kvm)$ ]]
  verify_guest 302
  guest 'python3 -' <<'PY'
import pathlib, sqlite3
with sqlite3.connect('project.db') as db:
    db.execute('create table edits (value text)')
    db.execute("insert into edits values ('saved')")
pathlib.Path('marker').write_text('saved\n')
PY
  guest 'dd if=/dev/urandom of=payload bs=1M count=32 status=none && sync &&
         sha256sum marker project.db payload .ssh/authorized_keys /etc/machine-id /etc/ssh/ssh_host_ed25519_key.pub' > "$work/saved"
  printf '%s\n' "$prefix" > "$work/prefix"
  gateway seed
  docker exec "$server" cat /fixture/key > "$work/recovery-key"
  attach first
  scheduled first
  node systemctl disable --now homelab-vm-backup.timer
  points first 302 > "$work/selected"
  [[ $(wc -l < "$work/selected") == 1 ]]
  if [[ ${1:-} == incremental ]]; then
    guest 'echo newer > marker && dd if=/dev/urandom of=payload bs=1M count=32 status=none && sync'
    node systemctl start homelab-vm-backup.service
    node journalctl -u homelab-vm-backup.service -o cat | grep -F 'using fast incremental mode'
    points first 302 > "$work/latest"
    [[ $(wc -l < "$work/latest") == 2 ]]
    head -n 1 "$work/latest" | cmp - "$work/selected"
  else
    cp "$work/selected" "$work/latest"
  fi
  guest 'python3 -' <<'PY'
import pathlib, sqlite3
with sqlite3.connect('project.db') as db:
    db.execute("update edits set value='unsaved'")
    assert db.execute("select * from edits").fetchall() == [('unsaved',)]
pathlib.Path('marker').write_text('unsaved\n')
PY
  guest 'sync && grep -Fx unsaved marker'
  node qm shutdown 302 --timeout 180
  [[ $(node qm status 302) == 'status: stopped' ]]
  node pvesm set trial-first --disable 1
  # Recover solely with the separately saved key, even when the PR reuses a local volume.
  docker exec "$server" rm /fixture/key
  finish
  echo 'Encrypted VM point saved. Later edits confirmed, guest stopped and first PBS removed.'
}

trial_recover() {
  local selected net store=${1:-local-lvm}
  [[ $(node hostname -s) == "$TEST_HOST" && $(node systemd-detect-virt) =~ ^(qemu|kvm)$ ]]
  node 'test -d /sys/class/net/vmbr8/brif && test -z "$(ls -A /sys/class/net/vmbr8/brif)"'
  [[ -s $work/known_hosts && -s $work/recovery-key && -s $work/selected ]]
  selected=$(<"$work/selected")
  [[ $selected =~ ^trial-first:backup/vm/302/[0-9TZ:-]+$ ]]
  gateway recover
  docker exec -i "$server" sh -ec 'umask 077; test ! -e /fixture/key; cat > /fixture/key' < "$work/recovery-key"
  attach first
  points first 302 | cmp - "$work/latest"
  node qmrestore "$selected" 302 --storage "$store"
  [[ $(node qm status 302) == 'status: stopped' ]]
  net=$(node qm config 302 | grep '^net[0-9]')
  [[ $net != *$'\n'* && $net =~ ^net0:.*bridge=vmbr8(,|$) ]]
  node pvesh get "/nodes/$TEST_HOST/qemu/302/config" --output-format json |
    jq -e '(.onboot // 0) == 0'
  boot 302
  guest 'sha256sum -c - && grep -Fx saved marker' < "$work/saved"
  guest 'python3 -' <<'PY'
import sqlite3
with sqlite3.connect('file:project.db?mode=ro', uri=True) as db:
    assert db.execute('pragma integrity_check').fetchall() == [('ok',)]
    assert db.execute('select * from edits').fetchall() == [('saved',)]
PY
  echo 'Cold restore verified saved SQLite and file data, absence of later edits, identity and independent SSH.'
}
