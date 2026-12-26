# Sourced only by the disposable Drive runner. The two invocations use
# independent containers, volumes, bridge credentials and PBS caches.
umask 077
[[ $(node hostname -s) == "$TEST_HOST" && $(node systemd-detect-virt) =~ ^(qemu|kvm)$ ]]
[[ $(node 'ls -A /sys/class/net/vmbr8/brif') == "" || $2 == live-seed ]]
if [[ $2 == live-seed ]]; then
  verify_guest 302
  guest 'python3 -' <<'PY'
import pathlib, sqlite3
with sqlite3.connect('project.db') as db:
    db.execute('create table edits (value text)')
    db.execute("insert into edits values ('saved')")
pathlib.Path('marker').write_text('saved\n')
PY
  guest 'sync && sha256sum marker project.db .ssh/authorized_keys /etc/machine-id /etc/ssh/ssh_host_ed25519_key.pub' > "$work/saved"
  printf '%s\n' "$prefix" > "$work/prefix"
  gateway seed
  docker exec "$server" cat /fixture/key > "$work/recovery-key"
  attach first
  scheduled first
  node systemctl disable --now homelab-vm-backup.timer
  points first 302 > "$work/selected"
  [[ $(wc -l < "$work/selected") == 1 ]]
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
  finish
  echo 'Encrypted VM point saved on Drive. Later edits confirmed, guest stopped and first PBS removed.'
else
  [[ -s $work/known_hosts && -s $work/recovery-key && -s $work/selected ]]
  selected=$(<"$work/selected")
  [[ $selected =~ ^trial-first:backup/vm/302/[0-9TZ:-]+$ ]]
  gateway recover
  docker exec -i "$server" sh -ec 'umask 077; cat > /fixture/key' < "$work/recovery-key"
  attach first
  points first 302 | cmp - "$work/selected"
  node qmrestore "$selected" 302 --storage local-lvm
  [[ $(node qm status 302) == 'status: stopped' ]]
  net=$(node qm config 302 | grep '^net[0-9]')
  [[ $net != *$'\n'* && $net =~ ^net0:.*bridge=vmbr8(,|$) ]]
  node pvesm remove trial-first
  boot 302
  guest 'sha256sum -c - && grep -Fx saved marker' < "$work/saved"
  guest 'python3 -' <<'PY'
import sqlite3
with sqlite3.connect('file:project.db?mode=ro', uri=True) as db:
    assert db.execute('pragma integrity_check').fetchall() == [('ok',)]
    assert db.execute('select * from edits').fetchall() == [('saved',)]
PY
  finish
  echo 'Cold Drive restore verified saved SQLite and file data, absence of later edits, identity and independent SSH.'
fi
