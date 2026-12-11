# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/).

## [0.1.0] - 2026-12-11

### Added

- First public release, extracted from a private harness where it has run since November 2026.
- Claude, ChatGPT and Command Code providers with their own logins, rotating refresh tokens persisted
  before use, per-provider cadence, throttle and failure backoff that survives restarts.
- Tailnet-only HTTP API: quota snapshots, manual refresh, client observations, history and forecasts,
  AgentRouter key accounts and cross-harness telemetry.
- Hardened sample systemd unit in `deploy/`.

[0.1.0]: https://github.com/bromoket/quota-checker/releases/tag/v0.1.0
