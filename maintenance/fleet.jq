# Never publish machine names, individual counts or enrollment records.
(.reports | to_entries | map(.value)) as $all |
if ($all | length) == 0 or
   any($all[]; (.updates | type) != "number" or (.at | type) != "number" or
       .at > $now or ($now - .at) >= 15 * 60000) then "unknown"
elif any($all[]; .updates > 0) then "pending"
else "current" end
