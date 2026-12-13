#!/usr/bin/env bash
# Trusted runner only. Test resources never share the lab's enrollment store.
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
work=$(mktemp -d)
export HOMELAB_WORKDIR=$work HOSTS_FILE=$PWD/hosts.json
export DOMAIN=${DOMAIN:-skaria.cloud}
export ENROLL_URL=https://enroll.$DOMAIN
worker=homelab-enroll tag=tag:homelab
unset TEST_HOST TF_DIR
wrangler() { enroll/node_modules/.bin/wrangler "$@"; }
cleanup() {
  local status=$?
  if [[ -n ${TEST_HOST:-} ]]; then
    if [[ -n ${vm_pid:-} ]]; then kill "$vm_pid" 2>/dev/null || true; fi
    if [[ -f $work/test-exports ]]; then
      while read -r key; do wrangler r2 object delete "$key" --remote || status=1; done < "$work/test-exports"
    fi
    if [[ -s $work/dns-id ]]; then
      curl -fsS -X DELETE -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" \
        "https://api.cloudflare.com/client/v4/zones/$CLOUDFLARE_ZONE_ID/dns_records/$(cat "$work/dns-id")" >/dev/null || status=1
    fi
    if [[ -e $work/published ]]; then wrangler delete --config "$work/wrangler.json" --force || status=1; fi
  fi
  rm -rf -- "$work"
  exit "$status"
}
trap cleanup EXIT
if [[ -n ${LIVE_TEST:-} ]]; then
  worker=enroll-test-$(openssl rand -hex 5)
  tag=tag:homelab-test
  export TEST_HOST=probe-${worker#enroll-test-} ENROLL_URL=https://$worker.$DOMAIN
  export HOSTS_FILE=$work/hosts.json TF_DIR=$work/terraform
  jq -n --arg host "$TEST_HOST" '{($host): {generation: 1}}' > "$HOSTS_FILE"
  mkdir "$TF_DIR"
  cp terraform/{main,provider,versions}.tf "$TF_DIR/"
  echo '{"terraform":{"cloud":{"workspaces":{"name":"homelab-test"}}}}' > "$TF_DIR/cloud.tf.json"
  jq -n --arg host "$TEST_HOST" '{node_name: $host}' > "$TF_DIR/deployment.auto.tfvars.json"
  ssh-keygen -q -t ed25519 -N '' -f "$work/recovery"
  RECOVERY_SSH_KEY=$(cat "$work/recovery.pub")
  USB_TOKEN=$(openssl rand -hex 32)
  DEPLOY_TOKEN=$(openssl rand -hex 32)
  export USB_TOKEN DEPLOY_TOKEN
  unset DISPATCH_TOKEN
fi

cp -r enroll/src "$work/"
sed '/^\/\//d' enroll/wrangler.jsonc | jq --arg name "$worker" --arg tag "$tag" \
  --arg key "$RECOVERY_SSH_KEY" --arg hosts "$(jq -c . "$HOSTS_FILE")" '
  .name=$name | .routes[0].pattern=(env.ENROLL_URL | sub("^https://"; "")) |
  .vars += {PUBLIC_URL:env.ENROLL_URL, DOMAIN:env.DOMAIN, HOSTS:$hosts, RECOVERY_SSH_KEY:$key,
            TAILSCALE_TAG:$tag, GITHUB_REPO:env.GITHUB_REPOSITORY}' > "$work/wrangler.json"
jq -n --arg hash "$(printf %s "$USB_TOKEN" | sha256sum | cut -d" " -f1)" '
  {USB_TOKEN_SHA256:$hash, DEPLOY_TOKEN:env.DEPLOY_TOKEN, TAILSCALE_CLIENT_ID:env.TAILSCALE_CLIENT_ID,
   TAILSCALE_CLIENT_SECRET:env.TAILSCALE_CLIENT_SECRET, GITHUB_TOKEN:env.DISPATCH_TOKEN} |
  with_entries(select(.value != null))' > "$work/secrets.json"
wrangler deploy --config "$work/wrangler.json" --secrets-file "$work/secrets.json"
touch "$work/published"
if [[ -n ${TEST_HOST:-} ]]; then
  source scripts/live-test.sh
  boot_test_host
fi
scripts/deploy-lab.sh
if [[ -n ${TEST_HOST:-} ]]; then verify_test_guest; fi
