#!/usr/bin/env bash
installer_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
prepare_test_installer() (
  cd "$installer_dir"
  mkdir -p "$work/build/src"
  cp build-iso.sh "$work/build/"
  cp src/{select-disk,fetch-answer}.sh "$work/build/src/"
  sed '/^report()/r test/console.sh' src/authorize.sh > "$work/build/src/authorize.sh"
)

enter_code() {
  local code
  code=$(cd "$installer_dir" && SEED=${seed:?} node --input-type=module -e 'import { TOTP } from "otpauth"; console.log(new TOTP({secret:process.env.SEED}).generate())')
  send_keys "$1" "$code"
  console_wait "$work/$1" 'Type erase'
}

console_wait() {
  local serial=$1/serial expected=$2 pid
  pid=$(cat "$1/pid")
  echo "Waiting for $1 console: $expected"
  until grep -aFq "iso-test:$expected" "$serial"; do
    kill -0 "$pid"
    if grep -aFq 'iso-test:failed' "$serial"; then
      echo "Console failed waiting for $expected" >&2
      tail -c 512 "$serial" >&2
      return 1
    fi
    sleep 1
  done
}

send_keys() {
  local vm=$work/$1
  python3 - "$vm/qmp" "$2" <<'PY'
import json, socket, sys
with socket.socket(socket.AF_UNIX) as monitor:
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
    execute('input-send-event', events=[
        dict(type='key', data=dict(down=down, key=dict(type='qcode', data=key)))
        for key in [*sys.argv[2], 'ret'] for down in (True, False)
    ])
PY
}
