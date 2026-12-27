# What fits on a host

Compute and storage are accounted for separately on each Proxmox node.
For a 12-thread node reporting exactly 32 GiB, both platform VMs together
leave **9 vCPUs and 24 GiB** for other guests. That fits four 2-vCPU VMs
and one 1-vCPU VM if memory and the chosen datastores also fit. A powered-off
guest keeps its allocation.

## Where the numbers come from

A same-repository pull request supplies a limited Terraform proposal, with
no live credentials. The trusted capacity workflow compares it to private
Terraform state and live `pvesh` reads over pinned SSH. That is an early
estimate. For a [first guest on a new host](operations.md#first-vm-on-enrollment)
there is no hardware to measure yet. The live review marks the check deferred
until the node joins. Deploy checks the saved plan against fresh Proxmox HTTPS API
responses with its temporary token under the deploy lock. It checks again
after preparing images. No CPU, RAM, or drive-size inventory needs maintaining
in Git. PDM can help find the host. The node supplies the authoritative
allocation, guest, storage, hardware and pending-configuration data.

[Admission code](../deploy/capacity.py) reads node `status`, QEMU and LXC
lists, configurations and snapshots, storage definitions, active stores,
permissions, full volume inventories and thin-pool statistics. Disk growth
also compares current and pending configuration and verifies sizes after
apply. [Device checks](../deploy/devices.py) use live mappings, bus and
network inventory plus host device links. A check and an apply are separate
operations. An administrator can still change Proxmox between them.

## Allocation rules

- **CPU** — One vCPU per reported logical CPU, with no dedicated reserve for
  Proxmox. A vCPU here is one configured core times one socket. No credit
  for low usage, CPU limits or guests expected to run at different times.
  Hardware threads can share execution resources on a physical core.
- **Memory** — Subtract 2 GiB for Proxmox. Charge configured dedicated RAM.
  Ballooning and low memory use give no credit.
- **Existing guests** — Include all stopped, running and unmanaged VMs and
  containers. Count the larger of reported and configured CPU and RAM for
  each. An unconstrained container can be reported with all host CPUs.
  Templates consume storage, with no standing CPU or RAM charge.
- **New guests** — Charge all disks by declared size. CPU and memory default
  to the clone source when the whole block is omitted, otherwise to one core,
  one socket and 512 MiB without a source. Declare every inherited data disk.
  Each new cloud-init, EFI or TPM device adds 4 MiB on its own datastore.
- **Image preparation** — For each missing pinned template (9001, 9002 or
  9003), reserve 4 GiB plus 4 MiB on the template store. One temporary builder
  must fit with 1 vCPU and 2 GiB before guests are created. It runs serially.
- **Platform** — When placed, management uses 1 vCPU, 2 GiB and 24 GiB.
  Backup uses 2 vCPUs, 4 GiB, a 32 GiB OS disk and a persistent 64 GiB cache.
  Together those are 120 GiB plus two cloud-init disks and the template.
- **Updates** — Charge only increases in each dimension. An existing CPU
  overage does not prevent disk-only growth. An exact fit passes. Give no
  credit for a pending decrease or deletion in the same plan. A replacement
  must fit alongside the original. No capacity transfers between machines.
- **Storage commitments** — Include existing images, container volumes,
  detached disks and templates. Reserve another full volume size per Proxmox
  guest snapshot, excluding `current`. Offsite PBS restore points do not count
  as local snapshots. Round the 10% datastore reserve up to the next byte.
- **LVM-thin** — Use the smallest of reported available space, pool size less
  physical bytes used, and pool size less provisioned commitments. Subtract
  the 10% reserve. Before charging new space, require active, consistent pool
  statistics and metadata usage strictly below 90%. The separate `homelab`
  group dedicates 90% of its extents to the pool, leaving the balance for LVM.
  The two reserves together allow about 81% of the original group before
  guest commitments. `local-lvm` is a separate pool on the OS drive.
- **Local directory stores** — From reported available bytes subtract
  committed bytes that still need physical blocks and the 10% reserve.
  Credit file blocks already used up to the provisioned size. An absent used
  count gives no credit. A disk must fit in its selected store. The LVM pool
  may span several drives, with no redundancy.
- **Evidence** — Refuse incomplete plans, unknown sizes, locked guests,
  inconsistent identities and disk sizes, missing volumes, hidden listings,
  shared storage, unsupported storage types or inactive image stores. Container
  creation and file/download resources whose space cannot be budgeted are
  refused. Existing CPU or memory pressure only blocks additions to that
  resource. An unreadable inventory can block the whole check.
- **Hardware** — Require available bridges, unambiguous selectors, matching
  mappings and isolation of PCI functions as applicable. Protect assigned
  hardware, host networking and storage. Recheck placement on a move.

These are allocation limits. They do not guarantee CPU latency, throughput,
IOPS, working-set memory, usable space inside the guest or backup completion.
The VM check does not budget Google Drive quota, API limits or bandwidth.
The [monitor](monitoring.md) reports actual pressure separately. A 1 Gbit/s
link and the personal Drive subscription are shared resources.
