# Monthly maintenance

The [maintenance workflow](../.github/workflows/maintenance.yml) checks public
release information on the first of each month. Run it manually for a preview.
Select **Publish** on main to refresh the rolling issue. Only a description
marked by this workflow and owned by the GitHub Actions bot is replaced.
Comments stay intact. Close outstanding actions with focused PRs after review.
No run changes a pin, upgrades a machine or restarts a guest.

The check compares the pinned GitHub Action commits to the latest released
commits. It also covers Terraform, the PVE provider, Ansible, the installer ISO,
direct Worker packages and configured Debian and Ubuntu image releases.
Differences are candidates for investigation. Check compatibility and signatures
before changing a pin. Missing upstream information remains visible and does
not advance the last complete release check.

With lab monitoring enabled, the issue contains only an aggregate indication
of pending infrastructure updates. Missing or stale reports give an unknown
result. Check details in the private monitor. No guest package lists or
identifiers belong in the public issue. Owner-managed VMs are out of scope.

GitHub can [disable scheduled workflows after 60 days of inactivity](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#schedule)
in a public repository. The external check for a missing successful review
uses its own clock. Enable the workflow again and run a published review on
main after a missed month. Backups run independently of this workflow.
