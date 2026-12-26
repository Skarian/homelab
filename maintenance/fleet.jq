# Never publish machine names, individual counts or enrollment records.
[
  .reports[] as $host |
  $host,
  (($host.appliances // {})[] | {at:$host.at, updates:(if .ready then .updates else null end)})
] as $all |
if ($all | length) == 0 or
   any($all[]; (.updates | type) != "number" or (.at | type) != "number" or
       .at > $now or ($now - .at) >= 15 * 60000) then "unknown"
elif any($all[]; .updates > 0) then "pending"
else "current" end
