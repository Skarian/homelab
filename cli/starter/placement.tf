# Assign each appliance to a host from hosts.json. Null leaves it unplaced.
locals {
  placement = {
    management = null
    backup     = null
  }
}
