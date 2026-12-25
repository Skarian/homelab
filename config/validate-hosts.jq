def positive_integer: type == "number" and . >= 1 and . <= 9007199254740991 and floor == .;
if length != 1 or (.[0] | type) != "object" then error("Expected one host inventory") else .[0] end |
[(keys[]), (.[] | select(has("alias")) | .alias)] as $names |
[$ARGS.positional[] | split("/")[-1] | rtrimstr(".tf")] as $native |
if any($names[]; test("^[a-z]([a-z0-9-]{0,61}[a-z0-9])?\\z") | not) then error("Invalid host name")
elif any($names[]; . == "enroll" or . == "home" or . == "management" or . == "backup") then error("Reserved management name")
elif ($names | unique | length) != ($names | length) then error("Duplicate node ID or alias")
elif ($native - keys | length) > 0 then error("Terraform file without a matching host: \($native - keys)")
elif any(. as $hosts | $native[] | $hosts[.]; (.guests // {}) != {}) then error("Declare guests in Terraform or inventory, never both")
elif any($native[] as $host | $ARGS.named.previous[0][$host].guests[]?; .app)
then error("Hand off managed applications and their backups before switching a host to Terraform")
elif any(.[]; .generation | positive_integer | not) then error("Expected a positive integer generation")
elif any(.[]; has("canary_order") and (.canary_order | positive_integer | not)) then error("Expected a positive canary order")
elif ([.[] | .canary_order // empty] | group_by(.) | any(length > 1)) then error("Duplicate canary order")
elif length > 1 and all(.[]; .canary_order == null) then error("Designate a first host with canary_order")
elif any(.[]; .replace_generation != null and
  ((.replace_generation | positive_integer | not) or .generation != .replace_generation + 1))
then error("Replacement must advance exactly one generation")
elif any(.[]; has("guests") and (.guests | type) != "object") then error("Expected a guest map")
elif any(.[] | .guests // {} | to_entries[];
  (.key == "probe") != (.value.app == "probe" or .value.app == "probe-stopped"))
then error("Reserve the probe guest for probe or probe-stopped")
elif any(.[]; .guests.probe.data_disk != null) then error("The probe cannot use a separate /srv disk")
elif ([.[] | select(.guests.probe.app == "probe")] | length) > 1 then error("Only one probe writer is allowed")
else true end
