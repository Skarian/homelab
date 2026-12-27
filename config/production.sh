#!/usr/bin/env bash
# Run after checking out trusted main. Pre-wizard labs may only have config/domain.
set -euo pipefail
domain=${LAB_DOMAIN:-$(<config/domain)}
vault=${OP_VAULT:-$domain}
if [[ ! $domain =~ ^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$ ||
      ! $vault =~ ^[a-zA-Z0-9][a-zA-Z0-9_.\ -]{0,79}$ || $vault == *' ' ||
      ${vault,,} == homelab-staging || ${vault,,} == "$domain-staging" ]]; then
  echo 'Check LAB_DOMAIN and the production OP_VAULT with homelab credentials status.' >&2
  exit 1
fi
printf 'DOMAIN=%s\nVAULT=%s\n' "$domain" "$vault" >> "${GITHUB_ENV:?}"
