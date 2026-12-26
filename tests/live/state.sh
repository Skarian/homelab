#!/usr/bin/env bash
# Fresh runner after the parent VM is gone. A callback holding a state lock
# may still be finishing, so leave both objects for inspection in that case.
set -euo pipefail
[[ $GITHUB_EVENT_NAME == workflow_dispatch && $GITHUB_REF == refs/heads/main && $LIVE_TEST == 1 ]]
[[ $CLOUDFLARE_ACCOUNT_ID =~ ^[0-9a-f]{32}$ && $GITHUB_RUN_ID =~ ^[1-9][0-9]*$ && $GITHUB_RUN_ATTEMPT =~ ^[1-9][0-9]*$ ]]
key="testing/lab-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT/terraform.tfstate"
url="https://$CLOUDFLARE_ACCOUNT_ID.r2.cloudflarestorage.com/homelab-state/$key"
request() {
  curl -qsS --max-time 30 --retry 2 --aws-sigv4 aws:amz:auto:s3 \
    -u "${AWS_ACCESS_KEY_ID:?}:${AWS_SECRET_ACCESS_KEY:?}" -o /dev/null -w '%{http_code}' "$@"
}
[[ $(request --head "$url.tflock") == 404 ]] ||
  { echo "Cannot establish that $key is unlocked. Inspect the trial." >&2; exit 1; }
case $(request --head "$url") in
  404) echo "Confirmed removal of $key" ;;
  200)
    [[ $PARENT_RESULT == failure || $PARENT_RESULT == cancelled ]] ||
      { echo "Unexpected remaining state at $key" >&2; exit 1; }
    [[ $(request -X DELETE "$url") == 2?? && $(request --head "$url") == 404 ]]
    echo "Removed orphaned trial state $key" ;;
  *) echo "Could not verify $key" >&2; exit 1 ;;
esac
