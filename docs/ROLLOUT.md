# GSD Relay operator guide

## Install and verify

Use npm for normal installation on Linux. Pin the exact version for controlled deployment and keep it throughout enrollment, execution and recovery.

```sh
npm install -g @netspan/gsd-relay@1.0.3
gsd-relay --version
gsd-relay --help
```

Use that registry command once v1.0.3 is listed on npm. For earlier v1.0.1 packages, inspect the installed version with `npm ls -g --depth=0 @netspan/gsd-relay`. For a GitHub release tarball, verify the archive SHA-256 against the release's checksum file, then use `npm install -g /path/to/netspan-gsd-relay-1.0.3.tgz`. Verify the installed files against the approved deployment provenance where required. Keep the separately approved executable available for rollback. For a specialist deployment from a verified runtime archive, compare its executable mode, path and hashes with the approved manifest and use the versioned absolute executable path.

Install GSD Core 1.21.0 separately for Claude Code 2.1.358 and Codex CLI 0.177.4. Use your own first-party subscription logins and verify the effective allowance and billing policy. See the [README](../README.md) for standard project setup, upgrade, uninstall and conflict handling. See [release operations](https://github.com/netspan-ltd/gsd-relay/blob/main/docs/RELEASE.md) for the proposed owner-only staging procedure.

The ordinary workflow stops for inspection at ambiguous state or a failed provider. Automatic quota-driven successor dispatch and watchdog restart are disabled. The watchdog reports whether there is remaining work; it launches no child. Keep both natural quota exhaustion qualifications open. Private registries, changes to the frozen dependency graph, workstreams, native mid-stage checkpoints and gated quota handover are outside the initial support profile.

## Recover a planning stop

Preserve the planning directory and Relay stop record. Use `gsd-relay status` to inspect ownership. Confirm the prior supervisor and provider process have stopped before proceeding. Do not reset the private planning baseline or start another run while ownership or cleanup is uncertain.

Core 1.21.0 needs phase research to create the Nyquist validation strategy. With Nyquist enabled, enable research and check the phase's research and validation files. If an earlier version left plans without validation, preserve those plans and review the native planning recovery before approving any changes. Use `/gsd-plan-phase <phase> --research` in Claude or the corresponding `$gsd-plan-phase <phase> --research` in Codex after the operator approves that planning-only action. Review the resulting plans and same-phase validation strategy before resuming execution. Do not disable Nyquist or create a placeholder to clear the gate. Native planning may revise existing plans. Compare them with the saved copies and preserve completed work.

## Foreground review enrollment

The dedicated command governs a single ready, autonomous final plan in a remote-free, flat private-planning checkout. Prepare separate standalone source and target repositories on `relay-review-prototype`. Set the target's `refs/relay-integration/accepted` to the exact approved starting commit. Keep the journal and initially empty continuation in separate operator-owned mode 0700 directories outside both repositories. An enrolled source cannot use ordinary Relay run, resume, init, detach, or watchdog. The gate controls Relay entry points and its private accepted ref. External Git commands and release systems require their own protections.

Store the enrollment in the private journal as an operator-owned mode 0600 JSON file. Keep these values outside the distribution payload. Replace all paths and digests with verified values.

```json
{
  "version": 1,
  "spec": {
    "source": "/private/review-source",
    "target": "/private/review-target",
    "journal": "/private/review-journal",
    "base": "<full-approved-commit>",
    "phase": "1",
    "dependentPhase": "2",
    "owner": "approved-operator",
    "operation": "approved final source change",
    "changed": ["src/approved-change.ts"],
    "evidenceFiles": ["tests/acceptance.test.ts"],
    "summary": ".planning/phases/01-example/01-01-SUMMARY.md",
    "verification": ".planning/phases/01-example/01-VERIFICATION.md",
    "completionPaths": [".planning/ROADMAP.md", ".planning/STATE.md", ".planning/REQUIREMENTS.md", ".planning/state.json"],
    "planningMode": "local",
    "phaseAudit": true,
    "phaseAuditTransport": "native-gsd",
    "reviewMode": "claude-structured-v1",
    "projectVerification": {
      "mode": "public-pnpm-v1",
      "localEntry": "scripts/verify-local.mjs",
      "toolchain": "<approved-toolchain-digest>",
      "store": "<approved-store-inventory-digest>",
      "metadata": "<approved-public-metadata-inventory-digest>"
    }
  },
  "continuation": "/private/review-continuation",
  "tools": {
    "node": "/pinned/node/bin/node",
    "npm": "/pinned/node/lib/node_modules/npm",
    "pnpm": "/pinned/pnpm/12.31.0/pnpm"
  },
  "cache": {
    "store": "/private/approved-pnpm-store",
    "metadata": "/private/approved-public-metadata"
  },
  "claudeHome": "/operator/.claude",
  "codexHome": "/operator/.codex",
  "claude": "/pinned/claude",
  "codex": "/pinned/codex"
}
```

For the first profile, the verification toolchain is Node 26.15.1, npm 11.21.3 and pnpm native 12.31.0. Obtain the digest with the versioned Relay copy's trusted `review-operator.js` function `toolsIdentity`, passing the canonical paths from the enrollment. Obtain both cache digests with `hash(inventory(path))` from that module and `review-wave.js`. Verify the underlying binary identities independently before approval. Supply an approved pnpm content store and its matching public registry metadata, with workspace pointer entries and personal paths excluded. Keep those inputs read-only at their approved paths. The verifier copies the content store into scratch, provisions from an empty checkout, and records an exact installed content and links inventory. Generated pnpm workspace state has a separate digest.

Set `commit_docs: false`, ignore `.planning/` and `.gsd/`, and verify their absence from all accepted history. The owner compares `.planning/CRITERIA.md` with the genuine approved PRD, requirements, roadmap and plan must-haves, including original source identities and expected checks. Preflight displays the checkpoint. Run asks the terminal operator to confirm the digest of the exact enrollment, checkpoint and criteria bytes. `evidenceFiles` names the baseline checks and source context the reviewer needs, within the bounded submission size. Carry forward existing acceptance and human checkpoints. A required in-stage checkpoint makes this path ineligible.

Use `model_profile: "adaptive"`, `resolve_model_ids: false`, and explicit qualified model and effort overrides. The foreground profile expects previously approved Claude Sonnet 4.6 medium planning, Codex Terra medium implementation, Claude Sonnet 4.6 low native audits and structured independent review. Provide an already approved native plan. The command launches at most one provider process per remaining role and dispatches no planning or dependent phase. The Codex task sandbox permits local commits while Git configuration, hooks, control metadata and the enrollment fence remain read-only. The pinned `codex exec` selects the named profile with `-c 'default_permissions="relay_review"'` and stores the digest of the exact checked invocation. Preflight checks the exec argument parser with `--help` before enrollment and separately runs a local permission probe using the same configuration overrides. A mismatch blocks the launch. The review profile requires low, ASVS Level 1 native security policy, the native Nyquist and security hooks, disabled auto-advance and no extra verification hooks or workstreams. Use subscription authentication only.

Codex native initialization requires the canonical installed Core at `<codexHome>/gsd-core`, its sibling `<codexHome>/scripts/fix-slash-commands.cjs`, `<codexHome>/agents/gsd-executor.toml`, and the installed `.agents/skills/gsd-execute-phase/SKILL.md` alongside `<codexHome>`. The named profile exposes these assets read-only and binds their bytes at preflight. The task shell resolves `gsd_run` through the installed Core's `bin` directory with `GSD_RUNTIME=codex` and a disabled login shell. Preflight checks the private plan, criteria, requirements and config inside the sandbox and requires native initialization to select exactly the enrolled wave's plan with the approved executor model and effort. A project-local Core override is outside this profile and blocks preflight. The Claude audit and verification stages use the separately qualified canonical and project-relative Core alias and read-only startup assets.

For the foreground review profile, Nyquist and security each allow 12 native turns within 90 seconds. Final verification allows 10 turns within 120 seconds. These limits apply only to the native audit processes. The independent structured review uses its separate qualified protocol. Each native audit receives its report contract and must validate the fresh output against its actual findings. Its zero-byte report mount carries no prior audit state. Coverage evidence can settle Nyquist while independent review, promotion, restoration and fresh re-entry remain pending under their own gates. A host timeout, abnormal process exit or verified provider terminal error stops execution without settlement or another launch.

From the standalone source:

```bash
gsd-relay review preflight /private/review-journal/enrollment.json
gsd-relay review run /private/review-journal/enrollment.json
gsd-relay review resume /private/review-journal/enrollment.json
```

`preflight` performs readiness, authentication and allowance checks without a model turn. `run` requires the foreground owner. `resume` validates retained evidence and finishes a recoverable review or planning restoration without redispatching. An incomplete provider, audit or check claim blocks for reconciliation. It does not grant another attempt. Unsupported workflows use manual `/cr` from a separately approved workflow.

## Verify, stop and recover

The trusted local verification operation uses the exact tracked bytes of the provisional Git candidate. It runs in a network-disabled, credential-free environment after frozen provisioning and has limited writable scratch. A separate trusted public-registry audit uses the pinned toolchain and locked data. OS-enforced registry-only egress has not been demonstrated. Both verification receipts, native audits, the independent structured review and any required owner decision remain separate promotion gates. The reviewer runs without executable tools or MCP under the qualified profile.

Preserve the private journal and accepted source and planning state. Use status and the manual resume menu for ordinary quota or unclear execution outcomes. For the foreground profile, use the original pinned version and journal to reconcile a recoverable promotion intent before switching versions. Rollback changes the executable and operating policy at a consistent accepted boundary; it does not rewrite accepted history. If a required review or verification claim remains ambiguous, stop and obtain explicit operator guidance.

Ordinary deterministic CI uses only the checkout and declared inputs. Keep private acceptance-time artifact provenance outside CI inputs. Establish the provenance record first, check the actual consumed artifacts, and block on missing or mismatched records. The public source archive does not contain private phase and acceptance records.
