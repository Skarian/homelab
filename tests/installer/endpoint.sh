#!/bin/sh
set -eu
cd "$(dirname "$0")/../.."
. ./installer/src/endpoint.sh

for input in lab.test LAB.test enroll.lab.test https://enroll.lab.test https://enroll.lab.test/ https://enroll.lab.test/answer; do
  test "$(enrollment_origin "$input")" = https://enroll.lab.test
done
test "$(enrollment_origin enroll-test-43-1.lab.test)" = https://enroll-test-43-1.lab.test
for input in '' localhost 127.0.0.1 http://enroll.lab.test https://other.lab.test \
  'https://enroll.lab.test@evil.test' 'https://enroll.lab.test:80' \
  'https://enroll.lab.test/login' 'https://enroll.lab.test/answer?token=value' \
  'enroll.lab.test#x' '-lab.test' 'lab-.test' 'a..test' 'lab.test.' 'a b.test' \
  '*.test' 'lab\test.com' 'https://enroll.lab.test/../answer' "$(printf '%064d' 0).test"; do
  if enrollment_origin "$input"; then echo "Accepted invalid endpoint" >&2; exit 1; fi
done

report() { printf '%s\n' "$1" >&2; }
for input in '' 'lab.test\n' 'lab.test\ny' 'lab.test\nno\n'; do
  if printf '%b\n' "$input" | choose_enrollment 3<&0 2>/dev/null; then exit 1; fi
done
choose_enrollment 3<<EOF
typo..test
wrong.test
no
lab.test
yes
EOF
test "$url" = https://enroll.lab.test

# A caller cannot accidentally personalize an ISO using the old URL argument.
if bash installer/build-iso.sh media.iso https://enroll.lab.test/answer 2>/dev/null; then exit 1; fi
if bash installer/build-iso.sh media.iso --fixture 2>/dev/null; then exit 1; fi
echo 'PASS: local confirmation and domain checks'

# Exercise only the console request helper, with a local curl replacement.
client=$(mktemp -d)
trap 'rm -f "$client/curl" "$client/request" "$client/out" "$client/body" "$client/body.err"; rmdir "$client"' EXIT
sed -n '/^request() {/,/^}/p' installer/src/authorize.sh > "$client/request"
. "$client/request"
reply=$client/body
interfaces='{}'
report() { printf '%s\n' "$1" >> "$client/out"; }
json() { jq "$@"; }
cat > "$client/curl" <<'STUB'
#!/bin/sh
set -eu
grep -q 'Authorization: Bearer secret-code'
while [ "$1" != -o ]; do shift; done
printf '%s' 'private-grant' > "$2"
if [ "$fixture" = tls ]; then echo 'certificate chain failed' >&2; exit 60; fi
printf '%s' "$fixture"
STUB
chmod +x "$client/curl"
export fixture
fixture='200 '
request answer secret-code
test "$status" = 200 && test ! -f "$client/out"
fixture='424 10a6d12c-9a0b-4abc-9876-123456789abc'
request authorize secret-code
test "$status" = 424
grep -Fxq 'authorize returned HTTP 424 (reference 10a6d12c-9a0b-4abc-9876-123456789abc)' "$client/out"
fixture='502 unsafe-reference'
request answer secret-code
fixture=tls
request ready secret-code
request ready secret-code
test "$status" = 000
test "$(grep -c 'curl exit 60.*certificate chain failed' "$client/out")" = 1
if grep -Eq 'secret-code|private-grant|unsafe-reference' "$client/out"; then exit 1; fi
echo 'PASS: transport failure, status and private reference reach the installer console'
