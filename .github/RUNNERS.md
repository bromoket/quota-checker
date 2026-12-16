# Self-hosted CI on the Xeon (added 2026-12-17)

`ci.yml` runs on the Xeon: linux, macos. `release.yml` (publishing) stays on GitHub's runners, so release
credentials never reach the Xeon.

**Labels**
- linux: `[self-hosted, linux, x64, xeon, public]` (the shared, hardened `gha-public` account; one runner per repository)
- macos: `[self-hosted, macos, x64, xeon, public]` (macOS Tahoe 26 on Intel, a fresh VM per job; Apple Silicon is GitHub-hosted only)

**Who runs where.** Pushes to `main` and pull requests from this repository's own branches run on the Xeon. A pull
request from a fork runs on GitHub's runners (the `runs-on` expression), so nobody else's code reaches the Xeon.
The check names are `check (linux)`, `check (macos)` and `check (windows)` either way; the branch ruleset requires
them.

**One job at a time.** Every CI job on the Xeon, from every repository, takes one host-wide slot. GitHub counts the
wait against the job's `timeout-minutes`, so the job allows 120 minutes and each step has its own tight limit.

**Windows and macOS: one fresh VM per job.** The Xeon's `gha-ephemeral` service boots the VM from a clean golden
disk through a throwaway overlay, registers a one-job runner for this repository and destroys the VM afterwards.
Nothing (files, caches, credentials) carries over between jobs or repositories. Booting adds 15-60 s.

**Linux jobs** run as `gha-public`: no sudo, no Docker, internet only (LAN and tailnet blocked), 8 GB / 6 CPUs.
The account is shared and persistent, so global installs go to `$RUNNER_TEMP` (the workflow sets
`BUN_INSTALL_GLOBAL_DIR`, `BUN_INSTALL_BIN` and `PI_RUNTIME_NODE_MODULES`).
