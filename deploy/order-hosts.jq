$desired[0] as $d | .hosts as $hosts |
[$hosts | to_entries[] | select(.value.address and .value.name == .key and
  $d[.key].generation == .value.generation) | .key] as $ready |
($skipped | split("\n")) as $unchanged |
($ready - $unchanged) as $targets |
([$d | to_entries[] | select(.value.canary_order) | .key] - $unchanged |
  sort_by($d[.].canary_order) | first) as $first |
if any($hosts | to_entries[]; $d[.key] and .value.backup and .value.backup.kind != "vm")
  then error("Hand off managed applications and their backups before switching the deployment")
elif ($targets | length) > 1 and $first and ($targets | index($first)) == null
  then error("Designated first host \($first) is not enrolled at the requested generation")
elif ($targets | length) > 1 and $first == null
  then error("No named canary in this group of hosts. Set canary_order on a target before rolling out.")
else ($targets | sort_by(. != $first, .))[] as $name |
  [$name, $hosts[$name].address] | @tsv end
