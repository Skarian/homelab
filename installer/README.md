# Generic Homelab USB installer

Most operators can [download and verify the ISO](../docs/operations.md#usb-image)
on either Windows or macOS. This is an independent modification of the
[Proxmox VE installer](https://git.proxmox.com/?p=pve-installer.git).
Use it to install an x86-64 host. The machine that writes the USB can be
an Apple Silicon Mac.

The build has no configuration step for a particular lab. The console
asks for the domain, shows the normalized HTTPS destination and waits for
consent before sending NIC addresses. The Worker then checks eligibility
and a rotating code. Downloading, copying or losing the generic media
does not grant membership of a lab.

## Release from upstream

1. Review the installer changes, the pinned [Proxmox ISO](https://www.proxmox.com/en/downloads/proxmox-virtual-environment/iso)
   and the package sources in [the builder](build-iso.sh).
2. On the upstream repository, run **Actions → Enrollment** on the
   reviewed `main` commit. Only select **publish** when a public release
   is intended. Pull requests, enrollment preflight and normal manual
   runs just build and test.
3. The **distribution** job checks out the installer directory alone.
   It checks the base ISO and package signing key, installs the console
   fetcher and imports the Proxmox assistant configuration with
   `https://enroll.invalid/answer` as an inert placeholder. There is no
   per-lab URL file. The ISO targets x86-64 BIOS and UEFI systems and
   omits the legacy Apple HFS+ boot layout. A Mac can still write it.
   The job compares the USB EFI partition with the stock EFI image,
   reads back the boot entries, configuration, scripts and CA bundle,
   then checks the 2 GiB release limit.
4. **iso** boots a different image in QEMU with Secure Boot. That image
   has a test certificate and extra serial output. It types addresses,
   cancels, retries and exercises installation and reinstallation.
   Its first install fails before the disk is replaced. The test reads the
   error from the lab history, then retries the same disk as generation 2.
   The **worker** tests check authentication and one-use grants.
5. When all three jobs pass, **publish** verifies the distribution
   artifact and creates `homelab-usb-<commit>` with `homelab-installer.iso`
   and `SHA256SUMS`. The publisher never checks out code or reads lab
   credentials. Existing releases are never overwritten. The latest
   release URL remains reserved for the CLI.

## Optional development build

Use Bash and Docker with Linux containers. The container runs as
`linux/amd64` and needs `SYS_ADMIN` for the Proxmox tooling. Review the
builder first and choose a new output path in a dedicated directory.

```sh
mkdir -p out
bash installer/build-iso.sh out/homelab-installer.iso
```

This uses the same sources as the release build. A separately built ISO
can differ byte-for-byte from a release because of build timestamps and
packages. `homelab usb verify` is for the published file. Never distribute
the fixture built by `tests/installer/boot.sh` or a live rehearsal.
