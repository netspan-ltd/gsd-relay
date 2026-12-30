# GSD Relay

[![npm](https://img.shields.io/npm/v/@netspan/gsd-relay)](https://www.npmjs.com/package/@netspan/gsd-relay)
[![GitHub release](https://img.shields.io/github/v/release/netspan-ltd/gsd-relay)](https://github.com/netspan-ltd/gsd-relay/releases)
[![Verify](https://github.com/netspan-ltd/gsd-relay/actions/workflows/verify.yml/badge.svg)](https://github.com/netspan-ltd/gsd-relay/actions/workflows/verify.yml)
[![MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

GSD Relay coordinates Claude Code and OpenAI Codex in an existing [GSD Core](https://github.com/open-gsd/gsd-core) project. It routes normal GSD steps, stops for inspection when execution is uncertain, and provides a separate foreground workflow for independent implementation review and exact-candidate acceptance.

NETSPAN LTD independently develops GSD Relay for GSD Core. Relay is neither a fork nor an official product of GSD Core, OpenAI or Anthropic. Install the external tools and arrange your own provider subscriptions separately.

## Installation

Install the latest published version from npm.

```sh
npm install -g @netspan/gsd-relay
gsd-relay --version
gsd-relay --help
```

The version flag was introduced in v1.0.2. With v1.0.1, use `npm ls -g --depth=0 @netspan/gsd-relay` to check the global installation. Run the v1.0.3 registry examples after that version appears on the [npm versions page](https://www.npmjs.com/package/@netspan/gsd-relay?activeTab=versions).

```sh
# Pin a global installation
npm install -g @netspan/gsd-relay@1.0.3

# Run without a global installation
npx @netspan/gsd-relay --help
npx @netspan/gsd-relay@1.0.3 --help

# Install in a project and use its executable
npm install -D --save-exact @netspan/gsd-relay@1.0.3
npm exec -- gsd-relay --help
```

For the [GitHub release](https://github.com/netspan-ltd/gsd-relay/releases) alternative, download the release's npm tarball and `SHA256SUMS`. Verify the tarball against the entry for that file before installing. The same executable is available through either channel.

```sh
cd /path/to/downloads
grep -E '^[a-f0-9]{64}  netspan-gsd-relay-1\.0\.3\.tgz$' SHA256SUMS | sha256sum --check &&
  npm install -g "$PWD/netspan-gsd-relay-1.0.3.tgz"
gsd-relay --version
gsd-relay --help
```

## Prerequisites

- Node.js 22.16.0 or later is the package engine requirement. Release and packaging checks use Node.js 26.15.1 and npm 11.21.3.
- The qualified Linux profile uses GSD Core 1.21.0 in both Claude Code 2.1.358 and Codex CLI 0.177.4.
- Foreground review requires Bubblewrap and the verified isolation configuration. The fixed public-pnpm verification profile additionally uses native pnpm 12.31.0.
- Both provider CLIs need first-party subscription authentication. Confirm that the effective route uses your subscription and check current allowances and overage settings.

If the GSD Core installations are missing, use the pinned upstream installers.

```sh
npx @opengsd/gsd-core@1.21.0 --claude --global
npx @opengsd/gsd-core@1.21.0 --codex --global
claude auth status --json
codex login status
```

## Quick start

Start in an existing GSD-managed Git project with `.planning/ROADMAP.md`. Set up new projects using GSD Core first. Inspect the project and approve its runtime policy before starting a run.

```sh
cd /path/to/project
gsd-relay init
gsd-relay status
gsd-relay run --once
```

`init` sets the shared GSD profile to `model_profile: adaptive` and `resolve_model_ids: false` in `.planning/config.json`. It preserves unrelated settings. For private local planning, use `commit_docs: false` and keep `.planning/` and `.gsd/` out of Git. The initial seed for ordinary local execution should come from a clean, understood baseline.

Ordinary routing uses GSD's effective adaptive model and effort resolution. Claude handles planning and verification, and Codex handles implementation. Relay reports the resolved model and effort. The foreground workflow binds the runtime, model and effort explicitly in its enrollment. See the [operator guide](docs/ROLLOUT.md) for the qualified profiles.

## Ordinary orchestration

| Command | What it does |
| --- | --- |
| `run` | Continue the GSD phase loop until completion or a stop that needs attention. |
| `run --once` | Execute one selected native step and stop. |
| `run --verify-only` | Permit only native verification steps. |
| `run --detach` | Start ordinary execution in the background. Use `status` to inspect it. |
| `status` | Show relay ownership and the last recorded exit. |
| `resume` | Inspect the ordinary recovery menu and available continuation options. |
| `watchdog` | Report remaining work without restarting execution. |
| `--selftest` | Check offline handover logic, runtime and subscription preflight, and run headless GSD help on both providers. This can consume provider allowance. |

Use `gsd-relay run --help` for accepted flags. Only use `--trust-project` after inspecting the checkout. It trusts the project for Codex and can enable project config, instructions and hooks. Review saved Codex trust settings as well.

Planning follows the selected GSD Core's effective `workflow.research` setting. If `workflow.nyquist_validation` is enabled, keep research enabled. Relay stops before execution if the required phase validation strategy is missing, stale or malformed. See the [operator guide](docs/ROLLOUT.md) for recovery.

Ordinary exits include `0` for completion, `2` for invalid arguments, `3` when human attention is required and `5` for a fail-safe stop. Older records may report `4` for quota exhaustion. Automatic quota-driven successor dispatch is disabled.

## Independent foreground review

Use this separate workflow only with an approved private enrollment for one eligible autonomous final plan, with an accepted starting source identity and approved criteria. The [operator guide](docs/ROLLOUT.md) describes the native planning requirements, exact runtime profiles, isolation, named verification operations and separate private evidence storage. Use the same exact pinned executable version for enrollment, execution and recovery.

```sh
gsd-relay review --help
gsd-relay review preflight /path/to/private/enrollment.json
gsd-relay review run /path/to/private/enrollment.json
gsd-relay review resume /path/to/private/enrollment.json
```

Preflight checks the enrollment before provider dispatch. Starting a run requires the operator's confirmation. Acceptance requires exact-candidate checks, isolated local verification and a separate trusted public-registry audit, native audits and independent structured review. Promotion is source-only, and the enrolled private planning state is restored. Recovery reconciles retained evidence and leaves ambiguous or unfinished claims blocked.

## Security and verification

Foreground candidate execution runs without network or credentials. The separate trusted public-registry audit receives dependency inputs as data. OS-enforced registry-only egress has not been demonstrated for the external audit. Relay is a workflow tool with defined isolation boundaries. Review third-party project code before trusting it.

Clean-checkout CI runs with public source and declared build inputs. Private acceptance-time provenance separately binds the actual candidate and consumed artifacts to their approval. Keep private planning, receipts and transcripts outside the source and the distribution payload.

## Recovery, upgrade and rollback

For a foreground terminal run, interrupt with Ctrl-C, then check `gsd-relay status` and confirm the previous runtime has stopped before attempting continuation. Use the ordinary recovery menu for ordinary runs and `review resume` for an enrolled foreground run. Preserve accepted source and private planning if recovery reports an ambiguous boundary. Use manual recovery or independent `/cr` where the project exceeds the qualified profile.

```sh
npm install -g @netspan/gsd-relay@latest   # Upgrade to the latest published version
npm install -g @netspan/gsd-relay@1.0.2   # Roll back to the verified prior npm release
npm uninstall -g @netspan/gsd-relay
npm uninstall @netspan/gsd-relay          # For a project-local installation
```

Keep separately qualified installations intact and invoke them using their approved paths when required. If npm reports `EEXIST`, identify the active executable and prefix before changing anything.

```sh
command -v gsd-relay
ls -l "$(command -v gsd-relay)"
npm prefix -g
npm ls -g --depth=0
```

A development link can point outside the registry package installation. If you own the link and identified the linked package, unlink that specific package in its original npm prefix. Otherwise choose a clean prefix or a separate NVM Node installation. NVM normally keeps global packages separate by Node version. Avoid forcing npm to overwrite an unknown or qualified executable.

## Support matrix

| Status | Scope |
| --- | --- |
| Live-qualified | Normal subscription-backed execution through both providers. The enrolled R07 profile demonstrated native audits, independent review, source-only promotion, private planning restoration and idempotent re-entry. |
| Offline-verified | Exact checkout-byte verification and deterministic classification, process-cleanup and recovery safeguards. Main-push CI and the proposed staging workflow have separate acceptance checks. |
| Disabled | Automatic quota-driven handover and watchdog restart. |
| Deferred or unsupported | Authentic exhaustion qualification, gated successor dispatch, native mid-stage checkpoints, workstreams, private registries, dependency graph changes in the foreground profile and unqualified toolchain versions. |

## Development, reporting and licence

Run the deterministic suite with `node --test` under the pinned Node.js version. Public CI runs a focused subset. Release acceptance also uses the complete suite, real isolation tests, artifact verification and independent review.

Report usage defects through [GitHub Issues](https://github.com/netspan-ltd/gsd-relay/issues). Use [private vulnerability reporting](https://github.com/netspan-ltd/gsd-relay/security/advisories/new) for security findings and keep provider transcripts and private planning out of public reports.

GSD Relay is MIT-licensed. Copyright (c) 2026 NETSPAN LTD. See [LICENSE](LICENSE). GSD Core and the provider runtimes remain separately supplied under their own terms.
