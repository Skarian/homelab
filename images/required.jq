[.resource_changes[]?
 | select(.type == "proxmox_virtual_environment_vm")
 | .change
 | select(.actions | index("create"))
 | select(.after_unknown.clone | if type == "array" then .[0].node_name != true else . != true end)
 | .after as $vm | $vm.clone[]?
 | select((.node_name // "") == "" or .node_name == $vm.node_name)
 | .vm_id | numbers] | unique
