#!/usr/bin/env bash
# Exercise production host selection without provider access.
set -eu
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
mkdir -p "$tmp"/{scripts,enroll/node_modules/.bin}
cp scripts/{deploy-lab,progress,wait-dns}.sh "$tmp/scripts/"
cd "$tmp"
export tmp HOMELAB_WORKDIR=$tmp GITHUB_STEP_SUMMARY=$tmp/summary ENROLL_URL=https://example.invalid DEPLOY_TOKEN=fake
export CLOUDFLARE_API_TOKEN=fake CLOUDFLARE_ZONE_ID=fake
git() { echo test-commit; }
terraform() { echo '{}'; }
sudo() { [[ $* == 'tee -a /etc/hosts' ]] && cat >> pinned; }
export RUNNER_ENVIRONMENT=github-hosted
getent() {
  if [[ $2 == app.* ]]; then
    echo lookup >> lookups
    case $(wc -l < lookups) in
      1) return 2 ;;
      2) echo '127.0.0.2 STREAM'; return ;;
    esac
  fi
  echo '127.0.0.1 STREAM'
}
curl() {
  case "$*" in
    */hosts) jq '{hosts:map_values(. + {address:"127.0.0.1",host_keys:"key",ca:"ca",state:"joined"})}' records.json.in ;;
    *dns_records\?*name=app.*) echo "${existing:-null}" | jq '{result:[.]}' ;;
    *dns_records\?*) echo '{"result":[]}' ;;
    *dns_records*) echo "$*" >> dns; echo '{"result":{"id":"fake"}}' ;;
    */verified/*) echo "$*" >> verified ;;
    */progress*) cat >> events ;;
  esac
}
dig() { echo 'skaria.cloud. 240 IN SOA ns.example.org. admin.example.org. 1 2 3 4 300'; }
export -f git terraform curl getent dig sudo
ln -s /bin/true enroll/node_modules/.bin/wrangler
cat > scripts/deploy.sh <<'EOF'
#!/usr/bin/env bash
grep -Fxq "127.0.0.1 $HOMELAB_NODE.skaria.cloud" "$tmp/pinned" || exit 1
echo "$TF_CLI_ARGS_init $TF_VAR_guests" >> "$tmp/plans"
touch "$HOMELAB_WORKDIR/guests.tsv"
[[ $HOMELAB_NODE == second || ${success:-} == true ]]
EOF
chmod +x scripts/deploy.sh
echo '{"first":{"name":"first","generation":1},"second":{"name":"second","generation":1}}' > records.json.in
echo '{"first":{"generation":1},"second":{"generation":1,"guests":{"web":{"app":"web"}}}}' > hosts.json
if bash scripts/deploy-lab.sh; then exit 1; fi
grep -Fx -- '-backend-config=key=production/first/terraform.tfstate {}' plans
grep -Fx -- '-backend-config=key=production/second/terraform.tfstate {"web":{"app":"web"}}' plans
grep -F '"hosts":["first"]' events | grep 'first failed at'
grep -F 'first failed at' stage
test "$(wc -l < verified)" = 1
grep -q '/verified/second' verified
echo '{"first":{"generation":1,"guests":{"probe":{"app":"probe"}}},"second":{"generation":1,"guests":{"probe":{"app":"probe"}}}}' > hosts.json
if bash scripts/deploy-lab.sh; then exit 1; fi
test "$(wc -l < plans)" = 2
# List the destination first. The source must still run first and block it on failure.
echo '{"second":{"generation":1,"guests":{"probe":{"app":"probe"}}},"first":{"generation":1,"guests":{"probe":{"app":"probe-stopped"}}}}' > hosts.json
if bash scripts/deploy-lab.sh; then exit 1; fi
test "$(wc -l < plans)" = 3
tail -1 plans | grep probe-stopped
grep 'Skipping second' summary
if grep -F app.probe. dns; then exit 1; fi
export success=true
if existing='{"id":"manual"}' bash scripts/deploy-lab.sh; then exit 1; fi
if grep -F app.probe. dns; then exit 1; fi
existing='{"id":"owned","comment":"app.probe.skaria.cloud"}' bash scripts/deploy-lab.sh > deploy.log
grep 'remaining cache 240s' deploy.log
grep -F 'dns_records/owned -X PUT' dns
grep -F app.probe. dns
test "$(wc -l < lookups)" = 3
if grep -F app.probe. pinned; then exit 1; fi
tail -1 verified | grep /verified/second
# A stale A record must get time to expire even with no new-record wait.
dig() { echo 'app.probe.skaria.cloud. 59 IN A 127.0.0.2'; }
: > lookups
bash scripts/wait-dns.sh app.probe.skaria.cloud 127.0.0.1 0
