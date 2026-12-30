#!/usr/bin/env bash
# One continuous lab on a Linux machine with KVM and Docker: the packaged CLI,
# the enrollment Worker, the USB installer, Proxmox and the deployment
# workflows. Only outside providers are local stand-ins (lab.mjs).
#   tests/full/run.sh            start over and run every stage
#   tests/full/run.sh STAGE...   continue the saved lab with these stages
#   tests/full/run.sh stop       stop everything and remove host network changes
# Commit first. The workflows run the committed revision, like GitHub.
set -Eeuo pipefail
cd "$(dirname "$0")/../.."
engine=$PWD
export FULL_WORK=${FULL_WORK:-$HOME/work/full/lab}
work=$FULL_WORK cache=$FULL_WORK-cache
: "${FULL_TERRAFORM:=$(command -v terraform)}"
export FULL_TERRAFORM
domain=example.test host=node01 lan=10.99.0
passphrase=disposable-test-passphrase
trap 'echo "FAILED line $LINENO: $BASH_COMMAND" >&2' ERR

say() { printf '\n== %s %s\n' "$(date -u +%T)" "$*"; }
lab() { FULL_SOCKET=$work/tools.sock "$work/bin/provider" "$@"; }
# The private hosts file, resolver and CA bundle exist only in this mount namespace.
inside() {
  sudo nsenter -t "$(cat "$work/ns.pid")" -m setpriv --reuid "$(id -u)" --regid "$(id -g)" --init-groups \
    env -i -C "$work/owner" HOME="$work/owner" PATH="$work/owner/bin:$work/global/bin:/usr/local/bin:/usr/bin:/bin" \
    TERM=xterm LANG=C.UTF-8 NO_COLOR=1 SSH_AUTH_SOCK="$work/agent.sock" NODE_EXTRA_CA_CERTS="$work/ca.pem" "$@"
}
# Keep whole terminal sessions in cli/. Show the end of each.
show() { LC_ALL=C.UTF-8 sed -E 's/\x1b\[[0-9;?]*[a-zA-Z]//g; s/\r+$//; s/.*\r//; /[◒◐◓◑] /d' "$1" | grep -v '^$' | tail -n "${2:-15}"; }
homelab() {
  local log status=0
  log=$work/cli/$(date -u +%H%M%S)-$(tr -c 'a-z0-9\n' - <<<"$1${2:+-$2}").txt
  printf '$ homelab %s\n' "$*" > "$log"
  inside homelab "$@" >> "$log" 2>&1 || status=$?
  show "$log" 40
  printf '%s\t%s\n' "$status" "$*" >> "$work/results.tsv"
  return "$status"
}
expect() { local want=$1 status=0; shift; homelab "$@" || status=$?; [[ $status == "$want" ]] || { echo "Exit $status, expected $want" >&2; return 1; }; }
# Answer prompts like the owner would: owner 'command' 'Prompt' answer ...
owner() {
  local log status=0
  log=$work/cli/$(date -u +%H%M%S)-$(tr -c 'a-z0-9\n' - <<<"$1" | cut -c1-40).txt
  printf '$ homelab %s\n' "$1" > "$log"
  inside node "$engine/tests/full/owner.mjs" "$@" >> "$log" 2>&1 || status=$?
  show "$log"
  printf '%s\t%s\n' "$status" "$1" >> "$work/results.tsv"
  return "$status"
}
reads=('Check GitHub, Cloudflare and Tailscale?' y 'Check 1Password vaults and credentials?' y)
follow() {
  local id=$1 state want=${2:-success}
  while state=$(lab run "$id" | jq -r '.status + " " + (.conclusion // "")') && [[ $state != completed* ]]; do sleep 5; done
  echo "Run $id $state"
  [[ $state == "completed $want" ]] || { lab run "$id" | jq -r '.jobs[] | .name, (.steps[] | select(.conclusion == "failure") | "  failed: " + .name)'; return 1; }
}
commit() {
  # Merge a reviewed change to the lab's configuration repository.
  local before
  before=$(git -C "$work/config" rev-parse HEAD)
  git -C "$work/config" add -A
  git -C "$work/config" commit -qm "$1"
  git -C "$work/config" push -q origin main
  run=$(lab push "$before")
  echo "Run $run started for: $1"
}

network() {
  if [[ ! -d /sys/class/net/lab0 ]]; then
    sudo ip link add lab0 type bridge
    sudo ip address add $lan.1/24 dev lab0
    sudo ip link set lab0 up
    sudo ip tuntap add lab-tap mode tap user "$(id -un)"
    sudo ip link set lab-tap master lab0 up
    sudo sysctl -qw net.ipv4.ip_forward=1
    sudo iptables -t nat -A POSTROUTING -s $lan.0/24 ! -d $lan.0/24 -j MASQUERADE
  fi
  ip address show dev lab0 | grep -q "$lan.2/" || sudo ip address add $lan.2/24 dev lab0
  [[ -f $work/names ]] || : > "$work/names"
  if ! sudo pkill -0 -F "$work/dnsmasq.pid" 2>/dev/null; then
    sudo dnsmasq --user=root --pid-file="$work/dnsmasq.pid" --interface=lab0 --bind-interfaces --except-interface=lo --no-hosts \
      --addn-hosts="$work/names" --no-resolv --server="$(awk '/^nameserver/ {print $2; exit}' /etc/resolv.conf)" \
      --address=/r2.cloudflarestorage.com/$lan.1 --local=/$domain/ --dhcp-leasefile="$work/leases" \
      --dhcp-range=$lan.50,$lan.99,12h --dhcp-host=52:54:00:99:00:01,$lan.50 --dhcp-option=option:dns-server,$lan.1
  fi
}
serve() {
  local log=$work/server.log
  if [[ -f $work/ns.pid ]] && sudo kill -0 "$(cat "$work/ns.pid")" 2>/dev/null; then sudo kill "$(cat "$work/ns.pid")"; sleep 2; fi
  rm -f "$work/tools.sock"
  [[ -S $work/agent.sock ]] && SSH_AUTH_SOCK=$work/agent.sock ssh-add -l >/dev/null 2>&1 || {
    rm -f "$work/agent.sock"; ssh-agent -a "$work/agent.sock" >/dev/null; SSH_AUTH_SOCK=$work/agent.sock ssh-add -q "$work/runner-key"; }
  sudo env W="$work" ME="$(id -u)" MY="$(id -g)" NODE="$(command -v node)" SERVER="$engine/tests/full/lab.mjs" HOME="$HOME" \
    FULL_WORK="$work" FULL_TERRAFORM="$FULL_TERRAFORM" FULL_TRACE="${FULL_TRACE:-}" PATH="$PATH" TMPDIR="$work/tmp" \
    setsid unshare -m --propagation private bash -c '
      mount --bind "$W/hosts" /etc/hosts
      mount --bind "$W/resolv.conf" /etc/resolv.conf
      mount --bind "$W/bundle.pem" /etc/ssl/certs/ca-certificates.crt
      # OpenSSH ignores HOME. Give the owner a separate ~/.ssh.
      mkdir -p "$HOME/.ssh" && mount --bind "$W/owner/.ssh" "$HOME/.ssh"
      echo $$ > "$W/ns.pid"
      exec setpriv --reuid "$ME" --regid "$MY" --init-groups --inh-caps=+net_bind_service --ambient-caps=+net_bind_service "$NODE" "$SERVER"' \
    >> "$log" 2>&1 < /dev/null &
  until lab get worker >/dev/null 2>&1; do sleep 1; sudo kill -0 "$(cat "$work/ns.pid" 2>/dev/null)" 2>/dev/null || { tail "$log"; return 1; }; done
  # Never let a rehearsal reach a real provider.
  for name in api.github.com api.cloudflare.com api.tailscale.com tailscale.com x.r2.cloudflarestorage.com; do
    [[ $(inside getent ahostsv4 $name | awk 'NR == 1 {print $1}') == "$lan.1" ]] || { echo "$name is not local" >&2; return 1; }
  done
}
stop() {
  if [[ -f $work/vm/pid ]]; then kill "$(cat "$work/vm/pid")" 2>/dev/null || :; fi
  docker rm -f full-pbs >/dev/null 2>&1 || :
  if [[ -f $work/ns.pid ]]; then sudo kill "$(cat "$work/ns.pid")" 2>/dev/null || :; fi
  if [[ -S $work/agent.sock ]]; then pkill -f "ssh-agent -a $work/agent.sock" || :; fi
  sudo pkill -F "$work/dnsmasq.pid" 2>/dev/null || :
  sudo iptables -t nat -D POSTROUTING -s $lan.0/24 ! -d $lan.0/24 -j MASQUERADE 2>/dev/null || :
  sudo ip link del lab-tap 2>/dev/null || :
  sudo ip link del lab0 2>/dev/null || :
  if [[ -f $work/swap ]]; then sudo swapoff "$work/swap" 2>/dev/null || :; fi
}

package() {
  say 'Package and install the CLI'
  npm run --prefix cli build >/dev/null
  rm -f "$work"/*.tgz
  (cd cli && npm pack --silent --pack-destination "$work" >/dev/null)
  npm install --silent --global --prefix "$work/global" "$work"/*.tgz
  git rev-parse HEAD > "$work/revision"
}
# Move the running lab to the committed revision, like homelab update and its pull request.
upgrade() {
  package
  repin
  serve
  commit 'Update homelab'
  follow "$run"
}
prepare() {
  [[ -z $(git status --porcelain) ]] || { echo 'Commit the changes to rehearse first.' >&2; return 1; }
  [[ $work == */full/* ]]
  stop
  sudo rm -rf "$work"
  mkdir -p "$cache"/{pip,npm,terraform} "$work"/{bin,cli,tmp,owner/{bin,.ssh,.config/gh},r2/{homelab-state,homelab-recovery}}
  if (( $(free -m | awk '/^Swap/ {print $2}') < 2000 )); then
    sudo fallocate -l 2G "$work/swap"; sudo chmod 600 "$work/swap"; sudo mkswap -q "$work/swap"; sudo swapon "$work/swap"
  fi
  package
  say 'Create the test CA, keys and tools'
  account=$(printf 'a%.0s' {1..32})
  openssl req -x509 -newkey rsa:2048 -nodes -days 30 -subj '/CN=full rehearsal CA' \
    -addext keyUsage=critical,keyCertSign,cRLSign -keyout "$work/ca.key" -out "$work/ca.pem" 2>/dev/null
  ln -s "$cache" "$work/cache"
  openssl req -newkey rsa:2048 -nodes -subj /CN=rehearsal -keyout "$work/tls.key" -out "$work/tls.csr" 2>/dev/null
  openssl x509 -req -in "$work/tls.csr" -CA "$work/ca.pem" -CAkey "$work/ca.key" -days 30 -out "$work/tls.pem" 2>/dev/null -extfile <(
    printf 'authorityKeyIdentifier=keyid\nsubjectAltName=DNS:enroll.%s,DNS:backup.%s,DNS:api.github.com,DNS:api.cloudflare.com,DNS:api.tailscale.com,DNS:tailscale.com,DNS:%s.r2.cloudflarestorage.com,DNS:*.%s.r2.cloudflarestorage.com' \
      $domain $domain "$account" "$account")
  cat /etc/ssl/certs/ca-certificates.crt "$work/ca.pem" > "$work/bundle.pem"
  echo "nameserver $lan.1" > "$work/resolv.conf"
  cp /etc/hosts "$work/hosts.base"; cp /etc/hosts "$work/hosts"
  ssh-keygen -q -t ed25519 -N '' -C runner -f "$work/runner-key"
  ssh-keygen -q -t ed25519 -N $passphrase -C recovery -f "$work/owner/.ssh/homelab-recovery"
  ssh-keygen -q -t ed25519 -N '' -C '' -f "$work/owner/.ssh/id_ed25519"
  install -m 755 tests/full/provider.mjs "$work/bin/provider"
  for tool in op cf tailscale; do ln -s ../../bin/provider "$work/owner/bin/$tool"; done
  printf 'github.com:\n    oauth_token: fixture-gh\n    user: owner\n' > "$work/owner/.config/gh/hosts.yml"
  chmod 600 "$work/owner/.config/gh/hosts.yml"
  git init -q --bare -b main "$work/origin.git"
  git clone -q "$work/origin.git" "$work/config" 2>/dev/null
  git -C "$work/config" config user.name owner
  git -C "$work/config" config user.email owner@lab.test
  repin
  git -C "$work/config" add -A; git -C "$work/config" commit -qm 'Start homelab configuration'; git -C "$work/config" push -q origin HEAD:main
  network
  serve
  say 'Save what homelab init leaves behind'
  lab seed | tail -5
  mkdir -p "$work/owner/.config/homelab"
  echo '{"repo":"owner/homelab","id":172}' > "$work/owner/.config/homelab/repository.json"
}
# Write the starter files, or only the caller workflows of an existing lab.
repin() {
  node -e 'const {files} = JSON.parse(require("fs").readFileSync(process.argv[1])), fs = require("fs"), path = require("path")
    for (const [name, content] of Object.entries(files)) {
      const file = path.join(process.argv[2], name)
      if (fs.existsSync(file) && !name.startsWith(".github/")) continue
      fs.mkdirSync(path.dirname(file), {recursive: true}); fs.writeFileSync(file, content)
    }' "$work/global/lib/node_modules/@skarian/homelab/dist/starter.json" "$work/config"
}

activate() {
  say 'Add the first host, collect the preflight receipts and activate'
  owner "host add $host" 'Check GitHub for this host?' y 'Open this pull request on GitHub?' y
  follow "$(lab merge 1)" skipped
  git -C "$work/config" pull -q
  owner preflight "${reads[@]}" 'Do you have access on both devices' y 'Recovery key' '\r' 'Enter passphrase' "$passphrase\\r"
  owner activate "${reads[@]}" 'Publish the service and enable deployments once verified?' y
  homelab enrollment status --allow-providers --allow-vaults
}

qemu() {
  # Fit the 6 GB machine. Deployment itself refuses to overcommit the host.
  qemu-system-x86_64 -machine q35,accel=kvm,smm=on -cpu host -smp 2 -m "${FULL_MEMORY:-4608M}" -display none \
    -global driver=cfi.pflash01,property=secure,value=on \
    -drive if=pflash,format=raw,readonly=on,file=/usr/share/OVMF/OVMF_CODE_4M.ms.fd \
    -drive if=pflash,format=raw,file="$work/vm/vars.fd" \
    -drive if=virtio,format=raw,discard=unmap,detect-zeroes=unmap,cache=unsafe,file="$work/vm/os.raw" \
    -device qemu-xhci -drive if=none,id=usb,format=raw,readonly=on,file="$iso" -device usb-storage,drive=usb \
    -netdev tap,id=net,ifname=lab-tap,script=no,downscript=no -device virtio-net-pci,netdev=net,mac=52:54:00:99:00:01,romfile= \
    -serial file:"$work/vm/serial" -qmp unix:"$work/vm/qmp",server,nowait > "$work/vm/qemu.log" 2>&1 &
  echo $! > "$work/vm/pid"
}
boot() {
  source tests/installer/qemu.sh
  iso=$work/installer.iso
  say 'Build the USB image with the test CA'
  prepare_test_installer
  cp "$work/ca.pem" "$work/build/src/test-ca.pem"
  (umask 077; "$work/build/build-iso.sh" "$iso" --fixture) > "$work/iso.log" 2>&1
  sudo setfacl -m "u:$(id -u):rw" /dev/kvm
  if [[ -f $work/vm/pid ]]; then kill "$(cat "$work/vm/pid")" 2>/dev/null || :; sleep 2; fi
  rm -rf "$work/vm"; mkdir "$work/vm"
  : > "$work/vm/serial"
  truncate -s 120G "$work/vm/os.raw"
  cp /usr/share/OVMF/OVMF_VARS_4M.ms.fd "$work/vm/vars.fd"
  say 'Boot the installer'
  qemu
  enter_address vm $domain enroll.$domain 'Waiting for enrollment authorization'
  owner 'enrollment open' 'Check GitHub repository settings?' y 'Check 1Password and enrollment status' y 'and open enrollment?' y
  console_wait "$work/vm" 'Installer code'
  seed=$(lab field installer otp | sed 's/.*secret=//; s/&.*//')
  enter_code vm
  grep -aF 'iso-test:Host ' "$work/vm/serial" | tail -1
  send_keys vm erase Authorized
  joined
}
status() { inside homelab enrollment status --allow-providers --allow-vaults --json | jq -c --arg h $host '.data.hosts[] | select(.name == $h)'; }
joined() {
  local current previous='' deadline=$((SECONDS+3000))
  say 'Follow the installation in homelab enrollment status'
  while (( SECONDS < deadline )); do
    kill -0 "$(cat "$work/vm/pid")"
    current=$(status)
    if [[ $(jq -c 'del(.lastSeen)' <<<"$current") != "$previous" ]]; then
      previous=$(jq -c 'del(.lastSeen)' <<<"$current"); echo "$(date -u +%T) $previous"
    fi
    run=$(jq -r '.run // empty' <<<"$current")
    if [[ -n $run ]]; then
      # Unplug the USB drive. Its image needs the disk space of this machine.
      python3 - "$work/vm/qmp" <<'PY'
import json, socket, sys
with socket.socket(socket.AF_UNIX) as qmp:
    qmp.connect(sys.argv[1])
    stream = qmp.makefile("rw")
    stream.readline()
    for command in ({"execute": "qmp_capabilities"},
                    {"execute": "human-monitor-command", "arguments": {"command-line": "drive_del usb"}}):
        print(json.dumps(command), file=stream, flush=True)
        while "return" not in json.loads(stream.readline()): pass
PY
      rm -f "$work/installer.iso"
      follow "$run"
      return
    fi
    sleep 10
  done
  echo 'The host never joined' >&2; return 1
}

inventory() {
  say 'Read the verified host through the packaged CLI'
  homelab enrollment status --allow-providers --allow-vaults
  homelab host list
  homelab host inspect $host
  homelab host capacity
  homelab host capacity $host
  homelab host devices $host
  homelab vm list
  homelab logs
  homelab logs --lab --allow-providers --allow-vaults
  homelab doctor --providers --allow-providers
  homelab credentials status --allow-providers --allow-vaults
  homelab feature list
  homelab backup list
  homelab alerts list || :
  homelab status
  homelab health
}

# The owner's own SSH session on the host.
onhost() { inside ssh -i "$work/runner-key" -o StrictHostKeyChecking=accept-new root@$host.$domain "$@"; }
address() { onhost homelab-ip "$1"; }
vm() {
  say 'Add the VM from images/README.md and deploy it'
  mkdir -p "$work/config/terraform/hosts"
  sed -n '/^```hcl$/,/^```$/ {/^```/d; p}' images/README.md |
    sed "s|ssh-ed25519 REPLACE_WITH_OWNER_PUBLIC_KEY|$(cut -d' ' -f1,2 "$work/owner/.ssh/id_ed25519.pub")|" > "$work/config/terraform/hosts/$host.tf"
  commit 'Add the experiments VM'
  follow "$run"
}
guest() {
  local ip id
  homelab vm list
  homelab vm inspect experiments
  homelab host inspect $host
  homelab host capacity $host
  say 'Verify the first connection, then use vm ssh'
  read -r _ id ip < <(onhost homelab-ip experiments --with-id | tr '\t' ' ')
  echo "VM $id at $ip"
  onhost qm guest exec "$id" --timeout 0 -- cloud-init status --wait --long | jq -r '."out-data"' | head -3
  inside ssh-keyscan -t ed25519 "$ip" 2>/dev/null > "$work/guest-key"
  [[ $(onhost qm guest exec "$id" -- ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub | jq -r '."out-data"' | cut -d' ' -f2) == "$(ssh-keygen -lf "$work/guest-key" | cut -d' ' -f2)" ]]
  cat "$work/guest-key" >> "$work/owner/.ssh/known_hosts"
  printf 'Host experiments\n  HostName %s\n  User debian\n  IdentityFile %s\n' "$ip" "$work/owner/.ssh/id_ed25519" > "$work/owner/.ssh/config"
  owner 'vm ssh experiments' 'debian@experiments' 'id -un; sudo -n true && echo sudo works\r' 'sudo works' 'exit\r'
}

monitoring() {
  say 'Turn on monitoring and read the first host report'
  owner 'feature enable monitoring' 'Check 1Password and your hosts?' y 'Make these changes now?' y
}
alerting() {
  lab cron
  homelab status
  # A new installation has security updates pending, so it needs attention.
  expect 4 health
  homelab alerts list
  owner 'alerts resume' 'Resume' y
  owner 'alerts mute' 'Pause alert emails' y
}
variable() {
  # Same as gh variable set.
  local url=https://api.github.com/repos/owner/homelab/actions/variables data="{\"name\":\"$1\",\"value\":\"$2\"}"
  local send=(inside curl -fsS -o /dev/null -H 'Authorization: Bearer fixture-gh' -H 'Content-Type: application/json' -d "$data")
  "${send[@]}" "$url" 2>/dev/null || "${send[@]}" -X PATCH "$url/$1"
}
platform() {
  local dir=$work/platform
  [[ -x $cache/ansible/bin/ansible-playbook ]] || {
    python3 -m venv "$cache/ansible"; "$cache/ansible/bin/pip" install -q -r deploy/requirements.txt; }
  rm -rf "$dir"; mkdir -p "$dir/nodes/$host"
  homelab host list --json >/dev/null
  curl -fsS --cacert "$work/ca.pem" --resolve "enroll.$domain:443:$lan.1" -H "Authorization: Bearer $(lab field deploy-token password)" \
    "https://enroll.$domain/hosts" > "$dir/records.json"
  jq -r '.hosts[] | [.name, .address] | @tsv' "$dir/records.json" > "$dir/hosts.tsv"
  printf 'Host %s\n  HostName %s\n  User root\n  HostKeyAlias %s\n  UserKnownHostsFile %s\n' $host "$(cut -f2 "$dir/hosts.tsv")" $host.$domain \
    "$work/owner/.ssh/known_hosts" > "$dir/nodes/$host/ssh_config"
  printf '[proxmox]\n%s ansible_user=root\n' $host > "$dir/nodes/$host/inventory.ini"
  echo '{}' > "$dir/nodes/$host/platform.json"
  inside env DOMAIN=$domain RECOVERY_VAULT_ID="$(lab get envs | jq -r .production.variables.RECOVERY_VAULT_ID)" \
    OP_SERVICE_ACCOUNT_TOKEN="$(lab get secrets | jq -r .OP_SERVICE_ACCOUNT_TOKEN)" DEPLOY_TOKEN="$(lab field deploy-token password)" \
    PATH="$cache/ansible/bin:$work/owner/bin:/usr/local/bin:/usr/bin:/bin" python3 -B "$engine/tests/full/platform.py" "$1" "$dir"
}
# Preview, copy the confirmation like an owner, then send and follow the run.
approve() {
  local confirm
  homelab "$@" --dry-run
  confirm=$(tail -n 3 "$(ls -t "$work"/cli/*.txt | head -1)" | grep -o -- '--confirm .*')
  homelab "$@" $confirm
  follow "$(last_run)"
}
power() {
  say 'Turn on power commands without a management VM and use them'
  expect 1 vm stop experiments --dry-run
  platform power
  for name in LAB_DASHBOARDS LAB_PLATFORM LAB_POWER; do variable $name true; done
  approve vm stop experiments
}
restart() {
  owner 'vm ssh experiments' && return 1
  expect 1 vm stop experiments --dry-run
  approve vm start experiments
  # A guest that is still booting ignores this request. The private log must say so.
  if ! approve vm reboot experiments; then
    homelab logs --run "$(last_run)" --allow-providers
    homelab logs --lab --allow-providers --allow-vaults
    grep -q 'got timeout' "$(ls -t "$work"/cli/*.txt | head -1)"
  fi
  onhost 'until qm guest cmd 100 ping 2>/dev/null; do sleep 2; done'
  approve vm reboot experiments
  homelab vm list
}
reboot() {
  local previous deadline=$((SECONDS+480))
  say 'Reboot the host and wait for it and its VM to return'
  previous=$(onhost cat /proc/sys/kernel/random/boot_id)
  onhost 'until qm guest cmd 100 ping 2>/dev/null; do sleep 2; done'
  approve host reboot $host
  until [[ $(onhost -o ConnectTimeout=5 cat /proc/sys/kernel/random/boot_id 2>/dev/null || echo "$previous") != "$previous" ]]; do
    (( SECONDS < deadline )) || { echo 'The host did not reboot' >&2; return 1; }
    sleep 5
  done
  until inside homelab host inspect $host 2>/dev/null | tee "$work/tmp/inspect" | grep -q 'experiments.*running'; do
    (( SECONDS < deadline )) || { cat "$work/tmp/inspect"; return 1; }
    sleep 5
  done
  homelab host inspect $host
  lab cron
  homelab status
}

last_run() { lab runs | tail -1 | cut -f1; }
pbs() {
  say 'Start Proxmox Backup Server'
  onhost fstrim -a
  network
  docker build -q -t full-pbs-base tests/backup >/dev/null
  docker build -q -t full-pbs -f tests/full/pbs.Dockerfile tests/full >/dev/null
  docker rm -fv full-pbs >/dev/null 2>&1 || :
  docker run -d --name full-pbs --hostname backup -p $lan.2:443:8007 -v "$engine/tests/full/pbs.sh:/pbs.sh:ro" \
    -v "$engine/platform/dashboard.py:/usr/local/sbin/dashboard.py:ro" \
    -v "$work/tls.pem:/tls.pem:ro" -v "$work/tls.key:/tls.key:ro" full-pbs >/dev/null
  local deadline=$((SECONDS+90))
  until docker exec full-pbs test -e /run/ready 2>/dev/null; do
    (( SECONDS < deadline )) || { docker logs full-pbs 2>&1 | tail -20; return 1; }
    sleep 2
  done
}
backup() {
  say 'Commission encrypted backups through deploy/commission.py'
  # A deployment marks the host as backed up before commissioning. Edit the VM
  # in place, because a full Deploy stops without a running backup VM.
  variable LAB_VM_BACKUP true
  sed -i 's/^  name      = "experiments"$/&\n  description = "Rehearsal workload"/' "$work/config/terraform/hosts/$host.tf"
  commit 'Describe the experiments VM'
  follow "$run"
}
writer() {
  platform backup
}
saved() {
  say 'Wait for the first backup, then list it'
  local deadline=$((SECONDS+1200))
  until [[ $(inside homelab backup list --json | jq '.data.points | length') != 0 ]]; do
    if onhost systemctl is-failed -q homelab-vm-backup.service; then onhost journalctl -u homelab-vm-backup --no-pager | tail -30; return 1; fi
    (( SECONDS < deadline )) || return 1
    sleep 10
  done
  homelab backup list
  homelab backup history
  homelab status
}
restore() {
  say 'Restore the VM as an isolated copy, directly and through a prepared request'
  local options=(--to $host --storage local-lvm) snapshot request
  snapshot=$(inside homelab backup list --json | jq -r '.data.points[0].snapshot')
  homelab backup restore experiments --source $host --snapshot "$snapshot" "${options[@]}" --id 402 --dry-run
  homelab backup restore experiments --source $host --snapshot "$snapshot" "${options[@]}" --id 402 --prepare --yes
  request=$(grep -oE '[a-f0-9]{32}$' "$(ls -t "$work"/cli/*.txt | head -1)")
  owner "backup approve $request" 'Approve and start this isolated restore now?' y
  follow "$(last_run)"
  homelab vm inspect 402
  onhost 'blkdiscard -f /dev/pve/vm-402-disk-0; qm destroy 402 --purge'
  owner "backup restore experiments --source $host --snapshot $snapshot ${options[*]} --id 403" 'Start this isolated restore now?' y
  follow "$(last_run)"
  homelab vm list
  homelab backup history
}
retire() {
  say 'Remove the VM from Terraform. Deploy must take a final backup first'
  rm "$work/config/terraform/hosts/$host.tf"
  commit 'Retire the experiments VM'
  follow "$run"
  homelab vm list
  homelab backup list
  homelab backup history
}

others() {
  local deployed
  deployed=$(lab runs | awk -F'\t' '$4 == "deploy.yml" && $3 == "success" {id=$1} END {print id}')
  say 'Run the remaining commands that need no outside service'
  homelab version
  homelab completion bash >/dev/null
  homelab connect owner/homelab --dry-run --allow-providers
  homelab logs --run "$deployed" --r2 --allow-providers | tail -n 3
  homelab host shutdown $host --dry-run
  # This host cannot hold the management VM. The CLI must say so and change nothing.
  expect 1 feature enable power --dry-run --allow-vaults
  homelab staging status || :
  owner 'enrollment close' 'Check GitHub repository settings?' y 'Check 1Password and enrollment status' y 'Close enrollment now?' y
  homelab enrollment status --allow-providers --allow-vaults
}

for stage in "${@:-prepare activate boot inventory vm guest monitoring alerting power restart reboot pbs backup writer saved restore retire others}"; do for step in $stage; do "$step"; done; done
