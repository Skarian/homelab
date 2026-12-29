revoke_pve_token() {
  local status=$1 profile=$2 node=$3 id=$4 cleanup=0
  ssh -n -F "$profile" -o BatchMode=yes -o ConnectTimeout=20 "$node" \
    pveum user token remove terraform@pve "$id" || cleanup=$?
  if (( cleanup )); then
    echo "Failed to revoke temporary Proxmox token $id on $node (exit $cleanup, original exit $status). Check the token before its six-hour expiry." >&2
  fi
  exit "$((status != 0 ? status : cleanup))"
}

pve_token() {
  local node=$1 id json cleanup
  id="run-$(date +%s)-$RANDOM"
  json=$(ssh -F "$HOMELAB_SSH_CONFIG" "$node" pveum user token add terraform@pve "$id" \
    --privsep 0 --expire $(($(date +%s) + 6 * 3600)) --output-format json)

  printf -v cleanup 'revoke_pve_token "$?" %q %q %q' "$HOMELAB_SSH_CONFIG" "$node" "$id"
  trap "$cleanup" EXIT
  TF_VAR_pve_api_token=$(jq -er 'if (."full-tokenid" | type == "string" and length > 0) and
      (.value | type == "string" and length > 0) then ."full-tokenid" + "=" + .value
    else error("Proxmox did not return a token ID and value") end' <<<"$json")
  export TF_VAR_pve_api_token
  if [[ -n ${GITHUB_ACTIONS:-} ]]; then echo "::add-mask::${TF_VAR_pve_api_token#*=}"; fi
}
