#!/usr/bin/env bash
# Source only in the isolated rollout fixture. The fleet driver and node
# deployment are unmodified. Replace the cloud services at their CLI boundaries.
export DOMAIN=proxbase.internal ENROLL_URL=https://worker.invalid DEPLOY_TOKEN=fixture
export CLOUDFLARE_API_TOKEN=fixture CLOUDFLARE_ZONE_ID=fixture
export GITHUB_EVENT_NAME=push
unset RUNNER_ENVIRONMENT TEST_HOST LAB_MONITORING LAB_VM_BACKUP LAB_PLATFORM LAB_DASHBOARDS

curl() {
  local host record commit
  : "${fleet:?}" "${round:?}"
  case "$*" in
    *"https://pve1.$DOMAIN:8006/api2/json/access/domains"|*"https://spare1.$DOMAIN:8006/api2/json/access/domains")
      command curl "$@" ;;
    *"$ENROLL_URL/hosts"|*"$ENROLL_URL/export")
      jq -s '{open:true, hosts:INDEX(.[]; .name)}' "$fleet"/{pve1,spare1}.json ;;
    *"$ENROLL_URL/progress")
      host=$HOMELAB_NODE
      record=$fleet/$host.json
      if [[ ! -f $round/$host.started ]]; then
        touch "$round/$host.started"
        echo "started $host" >> "$round/events"
      fi
      jq -e --slurpfile prior "$record" 'select(.hosts == [$prior[0].name]) |
        $prior[0] + {deployment:{commit,run,stage}}' > "$record.new" && mv "$record.new" "$record" ;;
    *"$ENROLL_URL/verified/"*)
      host=${4##*/}
      [[ $host == pve1 || $host == spare1 ]] || return 1
      commit=$(jq -er '.commit' <<<"${!#}") || return 1
      [[ $commit == "$(git rev-parse HEAD)" ]] || return 1
      record=$fleet/$host.json
      jq -e --arg commit "$commit" 'select(.deployment.commit == $commit) |
        .state="verified" | .verified_commit=$commit | .deployment.stage="Verified"' "$record" > "$record.new" &&
        mv "$record.new" "$record" && echo "verified $host" >> "$round/events" ;;
    *"https://api.cloudflare.com/client/v4/zones/fixture/dns_records?"*) echo '{"success":true,"result":[]}' ;;
    *"https://api.cloudflare.com/client/v4/zones/fixture/dns_records -X POST"*) echo '{"result":{"id":"fixture"}}' ;;
    *) echo "Unexpected external service in rollout test" >&2; return 1 ;;
  esac
}

ssh() {
  # Preflight is the first user of each generated SSH config. Add only
  # Proxbase's forwarded port and key. Keep the enrollment key pin.
  if [[ ${*: -2} == 'hostname -s' ]]; then
    local host=${*: -3:1}
    [[ $1 == -n && $2 == -F && $3 == "$round/nodes/$host/ssh_config" ]] || return 1
    if ! grep -q 'Port 2222' "$3"; then cat "$fleet/$host.options" >> "$3"; fi
  elif [[ ${!#} == 'tailscale set --hostname='* ]]; then
    printf '{"Self":{"DNSName":"%s.fixture.test."}}\n' "$HOMELAB_NODE"
    return
  fi
  command ssh "$@"
}

terraform() {
  if [[ $1 == init ]]; then
    # Keep the real backend key and a persistent, separately locked local
    # state per host across fresh runner workdirs. Never initialize R2.
    local key=production/$HOMELAB_NODE/terraform.tfstate
    [[ ${TF_CLI_ARGS_init:?} == "-backend-config=key=$key" ]] || return 1
    mkdir -p "$fleet/production/$HOMELAB_NODE" "$fleet/plugins/$HOMELAB_NODE"
    TF_CLI_ARGS_init="-backend-config=path=$fleet/$key" TF_PLUGIN_CACHE_DIR="$fleet/plugins/$HOMELAB_NODE" \
      command terraform "$@"
  else
    command terraform "$@"
  fi
}
export -f curl ssh terraform
