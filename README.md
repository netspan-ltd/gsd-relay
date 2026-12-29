# GSD Relay

GSD Relay is an independent orchestration tool developed by NETSPAN LTD for use with [GSD Core](https://github.com/open-gsd/gsd-core). It coordinates Claude Code and OpenAI Codex through their separately installed, subscription-backed CLIs. NETSPAN created the Relay codebase independently, with its own history and no upstream fork ancestry. The project has no official affiliation with or endorsement from Open GSD, Anthropic or OpenAI.

Relay uses GSD's public planning state to select work, preserve progress across interruptions and stop when it cannot verify a safe boundary. Existing GSD projects can adopt it at a clean, eligible point in their current milestone. An opt-in foreground profile binds verification and independent review to the exact source tree and private planning state before promotion.

## Overview

Relay assigns planning and verification to Claude and implementation to Codex in the ordinary GSD flow. The eligible foreground review flow adds independent review before accepting the exact provisional source tree and restoring private planning. Safe stops preserve a verified boundary for manual recovery.

## Capabilities and qualification

| Workflow | Evidence |
| --- | --- |
| Ordinary GSD supervision | Live headless commands and a native Codex execute wave were observed at the pinned versions. One writer at a time, state-driven routing, resume checks and quota handling have deterministic coverage. Natural Claude and Codex exhaustion and automatic live handover remain unqualified. |
| Foreground implementation review | R07 demonstrated one ready autonomous final plan in an installed, isolated private-planning profile, with native Nyquist, security and final verification, independent structured review, source-only promotion, exact planning restoration and idempotent re-entry. |
| Exact checkout verification | CRG-27 adds an independently accepted offline control validating the provisioned checkout's tracked bytes against committed blobs immediately before the named local check. |

Automatic quota-driven successor dispatch is disabled in v1.0.1. Relay stops for manual handling at quota exhaustion, ambiguous output or failed execution. Generic HTTP 429 and legacy quota text can help diagnose a stop. Use the supported manual recovery procedure from a verified clean boundary.

The foreground profile supports an approved frozen public dependency graph. Keep dependency changes, private registries, native mid-stage human checkpoints, multi-workstreams, unsupported runtime versions and foreground gated quota handover on a separately approved manual workflow. Use manual `/cr` where available. A manual review does not settle an existing automated enrollment.

## Prerequisites and installation

- An existing standalone Git checkout with a GSD `.planning/ROADMAP.md`. Use a verified phase boundary and commit attributable progress.
- The npm package requires Node.js 22.16.0 or later. The pinned Linux release verification uses Node 26.15.1. This engine constraint is separate from the foreground runtime qualification. Use the tested Linux environment for the foreground profile. That profile uses Bubblewrap and Linux process/namespace isolation; other operating systems are outside its qualified scope.
- [GSD Core 1.21.0](https://github.com/open-gsd/gsd-core/releases/tag/v1.21.0) installed for both hosts, Claude Code 2.1.358 and Codex CLI 0.177.4. The separate public-pnpm verification profile uses Node 26.15.1, npm 11.21.3 and native pnpm 12.31.0.
- Your own supported first-party Claude and ChatGPT/Codex sign-ins. Relay does not include the runtimes, subscription access or account allowance.

Install Core with its upstream installer when it is missing:

```sh
npx @opengsd/gsd-core@1.21.0 --claude --global
npx @opengsd/gsd-core@1.21.0 --codex --global
```

For Relay, unpack the reviewed versioned directory, compare the complete path/mode/digest manifest with the approved release manifest, and invoke the CLI by absolute path. The same command works from a verified source checkout. Keep the prior verified directory until rollback has been tested. For a new installation, use npm once the desired version is listed on the registry. Verified GitHub release artifacts are an alternative and remain the installation route for v1.0.0.

```sh
RELAY_DIR=/absolute/path/to/verified/gsd-relay
node "$RELAY_DIR/bin/gsd-relay.js" --help
claude auth status --json
codex login status
```

Verify the unpacked artifact against the approved release manifest before using it. See the [operator guide](docs/ROLLOUT.md) for enrollment and recovery.

### Install from npm

Use these commands when the desired version is available on npm. The examples pin v1.0.1 where an exact version is needed.

```sh
npm install -g @netspan/gsd-relay
gsd-relay --help

npm install -g @netspan/gsd-relay@1.0.1
npx @netspan/gsd-relay --help

npm install -D --save-exact @netspan/gsd-relay@1.0.1
npm exec -- gsd-relay --help
```

For an approved local archive, substitute its verified absolute `.tgz` path for the registry specifier. Upgrade or roll back an npm installation by specifying an exact available version or verified archive. The first npm release has no previous npm version to select. To return to v1.0.0, remove the npm-installed version and select the separately verified v1.0.0 GitHub artifact by absolute path. Use `npm uninstall -g @netspan/gsd-relay` for a global installation, or `npm uninstall @netspan/gsd-relay` from the project that installed it. Preserve the accepted project state and any private review evidence across these operations.

## Quick start

Start with a GSD-managed Git repository containing `.planning/ROADMAP.md`. Complete GSD project setup first if the project is new. Run these from the target checkout after approving its state and runtime policies. With a verified npm installation, use `gsd-relay` in place of the absolute Node invocation.

```sh
cd /path/to/project
node "$RELAY_DIR/bin/gsd-relay.js" status
node "$RELAY_DIR/bin/gsd-relay.js" init
node "$RELAY_DIR/bin/gsd-relay.js" run --once
```

`init` establishes the shared adaptive GSD profile and leaves GSD in charge of project progress. In local-planning mode, use `commit_docs: false` with ignored `.planning/` and `.gsd/`. Start from a known, clean baseline. The ordinary local run uses its recorded seed and flags newly dirty paths rather than trusting arbitrary partial work.

| Command | Behavior |
| --- | --- |
| `run` | Continue through GSD-selected stages until completion or an explicit stop. |
| `run --once` | Run one state-selected logical stage, then stop. |
| `run --verify-only` | Run only an eligible Claude verification stage. |
| `run --detach` | Start the selected ordinary run in the background. Inspect it with `status`. |
| `status`, `resume`, `watchdog` | Inspect active/last-exit state, inspect manual recovery options, or check whether ordinary work remains. |
| `--selftest` | Check the offline loop and both installed runtimes with live headless probes. It may consume provider allowance. |

Ordinary exit codes are `0` for completion, `2` for an invalid argument, `3` when human attention is needed, `4` for older records that report both runtimes exhausted, and `5` for a fail-safe stop. The watchdog is read-only in v1.0.1 and never restarts a quota-stopped run.

Use `run --trust-project` only for an approved checkout when it must load project-local Codex settings. If a verified project uses a local test server, `GSD_RELAY_CODEX_LOOPBACK_PREFLIGHT=1` enables a local bind check. A supported, narrowly scoped named profile can be selected with `GSD_RELAY_CODEX_PERMISSION_PROFILE`. These controls do not certify a project's server or browser behavior.

## Controlled foreground review

Prepare a remote-free, standalone enrollment with one eligible autonomous final plan, a trusted operator, explicit criteria, an approved baseline-tracked local verification entry point and the separate public-registry audit. Keep the enrollment and review journal outside source history. From the approved standalone source:

```sh
node "$RELAY_DIR/bin/gsd-relay.js" review --help
node "$RELAY_DIR/bin/gsd-relay.js" review preflight /path/to/private/enrollment.json
node "$RELAY_DIR/bin/gsd-relay.js" review run /path/to/private/enrollment.json
node "$RELAY_DIR/bin/gsd-relay.js" review resume /path/to/private/enrollment.json
```

Preflight verifies prerequisites without an implementation or review turn. The foreground operator confirms the exact enrollment before dispatch. A tested enrollment specifies the source and accepted target, selected phase and plan, approved source scope, criteria and evidence paths, private journal and continuation location, pinned tools and provider profiles. See the [operator guide](docs/ROLLOUT.md) for the exact schema and compatibility checks. `review resume` reconciles retained evidence and recoverable local restoration. It leaves an ambiguous or incomplete provider claim blocked.

## Roles, authentication and cost

The ordinary route uses GSD's installed adaptive tier maps, with Claude for planning and verification and Codex for execution. Role resolution uses GSD's effective configuration. The foreground command expects an already approved plan. The qualified profile uses Claude Sonnet 4.6 medium planning, Codex Terra medium implementation, and Claude Sonnet 4.6 low for native audits and structured independent review. Preflight binds the approved model, effort and executable; alternate profiles are outside qualification.

Sign into both providers directly. Relay uses approved first-party routes and keeps API-key and custom-provider billing paths out of its qualified profile. Check available quota and provider billing settings before use. A CLI process can consume subscription allowance and may have provider-controlled internal behavior. Relay cannot guarantee costs or unrestricted execution. The operator controls account-side overage settings and stops work when billing or authentication is uncertain.

## Evidence, stopping and rollback

The foreground verifier binds a provisional commit, actual tracked bytes and immutable private planning to checks, receipts and review. The local candidate check runs without network or credentials after frozen provisioning, with bounded scratch. The separately trusted public registry audit uses data-only inputs and a pinned toolchain. Registry-only OS egress is not a demonstrated guarantee.

The independent reviewer receives the approved evidence and has no executable tools or MCP in the qualified mode. Human approval, the audit chain, exact-candidate checks and successful independent review remain separate gates. Missing, stale or conflicting evidence blocks promotion. Relay uses local execution ownership and durable claims to prevent duplicate launches on re-entry. The foreground profile is a bounded isolation design, not a general-purpose sandbox.

Clean-checkout CI needs the checked-out source and declared build inputs. Establish private acceptance-time provenance before approval, installation or promotion where required, and verify the consumed artifacts against it. Keep planning snapshots, journals and transcripts out of Git and distribution.

Use Ctrl+C in the owning foreground terminal. For detached ordinary execution, identify the supervisor PID in `status` before sending it SIGTERM. Verify that the previous runtime and its descendants are gone before any continuation. Set `GSD_RELAY_STAGE_TIMEOUT_MS` to a positive integer up to 2147483647 where a bounded ordinary dispatch is required. `resume` presents read-only recovery choices based on the saved exit and current GSD state. For foreground review, preserve the enrollment and reconcile pending claims and promotion with the same pinned controller. Roll back by selecting the prior verified executable at a consistent accepted boundary. Preserve accepted Git state and private evidence. Use the manual workflow if any boundary cannot be verified.

## Licence and upstream relationship

Copyright © 2026 NETSPAN LTD. See the [MIT License](LICENSE) for the terms covering NETSPAN-owned Relay source, tests and documentation. Open GSD Core, Claude Code, Codex and the other external toolchains keep their own licences and terms. GSD Relay integrates with their public interfaces and ships separately.


## Project links

Use [GitHub releases](https://github.com/netspan-ltd/gsd-relay/releases) for published versions and verified artifacts. Report reproducible issues through [GitHub Issues](https://github.com/netspan-ltd/gsd-relay/issues) with runtime versions and a sanitised reproduction. Report security issues through [private vulnerability reporting](https://github.com/netspan-ltd/gsd-relay/security/advisories/new). Keep credentials, transcripts and private planning out of public issues and pull requests.

For contributions, branch from public main, run the deterministic checks, and open a pull request with the tested scope. The Linux PR check uses fixtures for CLI help, metadata, packaging, lifecycle and provider adapters. Complete real-isolation regressions, acceptance provenance and independent review remain separate release requirements.
