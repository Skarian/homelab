$desired[0] as $d | .hosts as $hosts |
[$hosts | to_entries[] | select(.value.address and .value.name == .key and
  $d[.key].generation == .value.generation) | .key] as $ready |
($skipped | split("\n")) as $unchanged |
($ready - $unchanged) as $targets |
(($ARGS.named.scoped // "") | split("\n")) as $scoped |
([$d | to_entries[] | select(.value.canary_order) | .key] - $unchanged |
  sort_by($d[.].canary_order) | first) as $first |
if any($hosts | to_entries[]; $d[.key] and .value.backup and .value.backup.kind != "vm")
  then error("Hand off managed applications and their backups before switching the deployment")
elif ($targets | length) > 1 and ($targets - $scoped | length) > 0 and $first and ($targets | index($first)) == null
  then error("Designated first host \($first) is not enrolled at the requested generation")
else ($targets | sort_by(. != $first, .))[] as $name |
  [$name, $hosts[$name].address] | @tsv end
