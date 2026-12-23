$desired[0] as $d | .hosts as $hosts |
[$d | to_entries[] | select(.value.guests.probe.app == "probe") | .key] as $owners |
[$d | to_entries[] | select(.value.guests.probe.app == "probe-stopped") | .key] as $stopped |
[$hosts | to_entries[] | select(.value.address and .value.name == .key and
  $d[.key].generation == .value.generation) | .key] as $ready |
if ($stopped | length) > 0 and $d[$owners[0] // ""].initialize_backup
  then error("A moved probe must restore its backup")
elif any($hosts | to_entries[]; .key as $k | .value.backup and ($owners + $stopped | index($k)) == null)
  then error("Declare the previous probe as probe-stopped")
elif ($stopped | length) > 0 and (($stopped + $owners) - $ready | length) > 0
  then error("Both sides of a probe move must be enrolled")
else ($ready | sort_by(. == $owners[0]))[] as $name |
  [$name, $hosts[$name].address, $d[$name].guests.probe.app // "-"] | @tsv end
