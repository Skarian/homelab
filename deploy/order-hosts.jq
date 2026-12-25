$desired[0] as $d | .hosts as $hosts |
[$d | to_entries[] | select(.value.guests.probe.app == "probe") | .key] as $owners |
[$d | to_entries[] | select(.value.guests.probe.app == "probe-stopped") | .key] as $stopped |
[$hosts | to_entries[] | select(.value.address and .value.name == .key and
  $d[.key].generation == .value.generation) | .key] as $ready |
($skipped | split("\n")) as $unchanged |
($ready - $unchanged) as $targets |
([$d | to_entries[] | select(.value.canary_order) | .key] - $unchanged |
  sort_by($d[.].canary_order) | first) as $first |
if ($stopped | length) > 0 and $d[$owners[0] // ""].initialize_backup
  then error("A moved probe must restore its backup")
elif any($hosts | to_entries[]; .key as $k | .value.backup and (.value.backup.kind? // "probe") != "vm" and
  ($owners + $stopped | index($k)) == null)
  then error("Declare the previous probe as probe-stopped")
elif ($stopped | length) > 0 and (($stopped + $owners) - $ready | length) > 0
  then error("Both sides of a probe move must be enrolled")
elif ($targets | length) > 1 and $first and ($targets | index($first)) == null
  then error("Designated first host \($first) is not enrolled at the requested generation")
elif ($targets | length) > 1 and $first == null
  then error("No named canary in this group of hosts. Set canary_order on a target before rolling out.")
elif ($stopped | length) > 0 and $first and $first == $owners[0]
  then error("The probe destination cannot run before its source")
else ($targets | sort_by(. != $first,
    (. as $n | ($stopped + $owners | index($n)) == null), . == $owners[0]))[] as $name |
  [$name, $hosts[$name].address, $d[$name].guests.probe.app // "-"] | @tsv end
