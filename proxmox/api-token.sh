pve_token() {
  local node=$1 id json
  id="run-$(date +%s)-$RANDOM"
  json=$(ssh -F "$HOMELAB_SSH_CONFIG" "$node" pveum user token add terraform@pve "$id" \
    --privsep 0 --expire $(($(date +%s) + 6 * 3600)) --output-format json)

  # shellcheck disable=SC2064
  trap "ssh -F '$HOMELAB_SSH_CONFIG' '$node' pveum user token remove terraform@pve '$id'" EXIT
  TF_VAR_pve_api_token=$(jq -r '."full-tokenid" + "=" + .value' <<<"$json")
  export TF_VAR_pve_api_token
  if [[ -n ${GITHUB_ACTIONS:-} ]]; then echo "::add-mask::${TF_VAR_pve_api_token#*=}"; fi
}
