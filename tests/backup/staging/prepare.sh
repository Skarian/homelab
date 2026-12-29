#!/usr/bin/env bash
# Materialize the three private files only on this job's temporary storage.
set -euo pipefail
umask 077
mkdir -m 0700 "${STAGING_DIR:?}"
cd "$STAGING_DIR"
if [[ ${STAGING_LOCAL:-} == true ]]; then
  echo backup.staging.lab.invalid > host
  openssl rand -hex 32 | tr -d '\n' > password
  openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=backup.staging.lab.invalid \
    -addext subjectAltName=DNS:backup.staging.lab.invalid -keyout key.pem -out chain.pem
  exit
fi
[[ $GITHUB_EVENT_NAME == workflow_dispatch && $GITHUB_REF == refs/heads/main ]] ||
  { echo 'Live staging requires a manual run on main' >&2; exit 1; }
[[ $STAGING_DOMAIN =~ ^[a-z0-9][a-z0-9.-]*\.[a-z]{2,}$ && $STAGING_DOMAIN != *.invalid ]] ||
  { echo 'Invalid STAGING_DOMAIN' >&2; exit 1; }
[[ -n ${STAGING_PASSWORD:?} && ${#STAGING_PASSWORD} -ge 32 && $STAGING_PASSWORD != *[[:cntrl:]]* ]] ||
  { echo 'The staging password needs at least 32 characters and no control characters' >&2; exit 1; }
echo "backup.staging.$STAGING_DOMAIN" > host
printf %s "$STAGING_PASSWORD" > password
printf %s "${STAGING_KEY:?}" | base64 -d > key.pem
printf %s "${STAGING_CHAIN:?}" | base64 -d > chain.pem
# The staging vault must not contain a wildcard or a production certificate.
[[ $(openssl x509 -in chain.pem -noout -ext subjectAltName | tail -n +2 | tr -d '[:space:]') == "DNS:$(<host)" ]] ||
  { echo 'The certificate must cover only the backup staging hostname' >&2; exit 1; }
openssl x509 -in chain.pem -noout -checkend 21600
openssl verify -purpose sslserver -verify_hostname "$(<host)" -untrusted chain.pem chain.pem
openssl x509 -in chain.pem -noout -pubkey > certificate.pub
openssl pkey -in key.pem -passin pass: -pubout | cmp - certificate.pub ||
  { echo 'The staging private key does not match the certificate' >&2; exit 1; }
