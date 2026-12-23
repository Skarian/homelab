export CURL_CA_BUNDLE="$client/test-ca.pem"
exec 4>/dev/ttyS0
report() {
  printf '%s\n' "$1" >&3
  printf 'iso-test:%s\n' "$1" >&4
}
trap 'stty "$settings" <&3; rm -f "$reply"; echo iso-test:failed >&4' EXIT
