#!/usr/bin/env bash
project_root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
console_idle_seconds=300
prepare_test_installer() (
  cd "$project_root/installer"
  mkdir -p "$work/build/src"
  cp build-iso.sh "$work/build/"
  cp src/{select-disk,fetch-answer,endpoint}.sh "$work/build/src/"
  sed '/^report()/r ../tests/installer/console.sh' src/authorize.sh > "$work/build/src/authorize.sh"
)

enter_address() {
  console_wait "$work/$1" 'Lab domain'
  send_keys "$1" "$2" "https://$3"
  send_keys "$1" yes "$4"
}

enter_code() {
  local code
  code=$(cd "$project_root/enroll" && SEED=${seed:?} node --input-type=module -e 'import { TOTP } from "otpauth"; console.log(new TOTP({secret:process.env.SEED}).generate())')
  send_keys "$1" "$code" "${2:-Type erase}"
}

console_wait() {
  local serial=$1/serial expected=$2 pid output
  pid=$(cat "$1/pid")
  echo "Waiting for $1 console: $expected"
  while true; do
    output=$(tail -c "+${3:-1}" "$serial" | grep -aF 'iso-test:' || true)
    [[ $output != *"iso-test:$expected"* ]] || return 0
    kill -0 "$pid"
    if grep -Eq 'iso-test:(failed|Cancelled|Invalid or used code|GitHub dispatch unavailable|Authorization failed|Connection lost|Grant expired|Enter six digits|No eligible internal disk|Disk unavailable for reuse|Recorded system disk|Install target changed|Disk changed)' <<< "$output" ||
       (( $(date +%s) - $(stat -c %Y "$serial") >= console_idle_seconds )); then
      echo "Console failed or stalled waiting for $expected" >&2
      echo "$output" >&2
      return 1
    fi
    sleep 1
  done
}

send_keys() {
  local vm=$work/$1 offset
  offset=$(stat -c %s "$vm/serial")
  python3 - "$vm/qmp" "$2" "$console_idle_seconds" <<'PY'
import json, socket, sys, time
with socket.socket(socket.AF_UNIX) as monitor:
    monitor.settimeout(int(sys.argv[3]))
    monitor.connect(sys.argv[1])
    stream = monitor.makefile('rb')
    def execute(command, **args):
        monitor.sendall(json.dumps(dict(execute=command, arguments=args)).encode() + b'\n')
        while 'event' in (reply := json.loads(stream.readline())):
            pass
        if 'return' not in reply:
            raise RuntimeError(reply)
    assert 'QMP' in json.loads(stream.readline())
    execute('qmp_capabilities')
    for char in [*sys.argv[2], 'ret']:
        key = {'.': 'dot', '-': 'minus'}.get(char, char)
        execute('input-send-event', events=[
            dict(type='key', data=dict(down=down, key=dict(type='qcode', data=key)))
            for down in (True, False)
        ])
        time.sleep(0.035)
PY
  console_wait "$vm" "$3" "$((offset + 1))"
}
