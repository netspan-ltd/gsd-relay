# Release operations

This procedure is for an independently accepted release. The stage-only workflow requires separate owner activation and a genuine staging run before it is live-qualified.

## Protect the staging route

1. In GitHub `netspan-ltd/gsd-relay`, open **Settings → Environments** and create `npm-release`. Public repositories support required deployment reviewers on current GitHub plans. Add a selected **branch** rule for `main` only. Keep `main` protected.
2. Set the owner as required deployment reviewer and disable administrator bypass. With a sole maintainer who dispatches the workflow, leave **Prevent self-review** off. The owner approves staging on GitHub and separately approves the staged bytes on npm. Independent acceptance precedes both actions. Add no environment secrets or npm credentials.
3. When a separately approved release is ready, open npm **@netspan/gsd-relay → Settings → Trusted publishing**. Add GitHub Actions for organisation `netspan-ltd`, repository `gsd-relay`, filename `publish-npm.yml`, and environment `npm-release`. Keep direct publish and dist-tag access off. The approved npm CLI has an equivalent owner-side procedure.

   ```sh
   npm trust github @netspan/gsd-relay --repo netspan-ltd/gsd-relay --file publish-npm.yml --env npm-release --allow-stage-publish --registry=https://registry.npmjs.org/
   npm trust list @netspan/gsd-relay --registry=https://registry.npmjs.org/
   ```

   npm documents a two-day first-success validation window. Set up trust when the reviewed workflow, release asset and approval are ready. After the route is proven, the owner can separately select npm's 2FA-required, token-disallowed package setting.

See [GitHub environment protection](https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/manage-environments) and [npm trusted publishing](https://docs.npmjs.com/trusted-publishers/).

## Prepare the approval record

Verify the candidate and its actual packed archive against immutable private acceptance-time provenance before tagging or uploading. Use an annotated public tag `v<version>` pointing to the exact released main commit, then upload the accepted `netspan-gsd-relay-<version>.tgz` without repacking it. Independently verify the public asset and record its GitHub asset ID and the annotated tag object's Git SHA. Hosted main CI, the complete regression suite, separate isolation verification and independent review are release evidence.

Set the `NPM_RELEASE_APPROVAL` variable in the protected environment using only these public values from the accepted record.

| Field | Value |
| --- | --- |
| `version` | Exact approved version, without a `v` prefix |
| `tagOid` | Annotated Git tag object SHA |
| `commit`, `tree` | Accepted release commit and exact tree SHAs |
| `assetId` | Published GitHub asset ID, represented as a JSON string |
| `archiveSha256` | SHA-256 of the accepted npm tarball |
| `integrity` | npm SHA-512 SRI of the accepted npm tarball |
| `inventorySha256` | SHA-256 of the accepted inventory, described below |

All values are JSON strings. Canonical inventory bytes are UTF-8 rows ordered by relative archive path under `package/`, with four-digit octal mode, lowercase SHA-256 digest and relative path separated by tabs and terminated by LF. Compute the expected digest from the already accepted inventory. Keep the private approval and receipts outside the workflow.

## Stage and approve

1. In your trusted npm session check `npm stage list @netspan/gsd-relay`. Confirm there is no pending stage or published copy of that version. Dispatch **Stage npm release** from protected `main` at the accepted release commit. Approve the `npm-release` deployment after checking the run and environment record.
2. The job verifies the exact release and artifact before invoking the stage-only CLI. It rejects a new attempt number and reports a failure rather than retrying. Runs are serialised. Before a fresh manual dispatch, inspect npm for pending stages and reconcile any prior ambiguous outcome. Clear the environment approval when finished.
3. Review the reported stage ID and metadata. Run `npm stage view "$stage_id"` and `npm stage download "$stage_id"` in your trusted session. Compare the bytes against the independently accepted archive and confirm the version, integrity and full inventory. Use `npm stage approve "$stage_id"` with interactive 2FA only after these checks pass.
4. Independently download the public registry artifact, verify its bytes, package metadata and dist-tag, then run disposable installation and rollback controls. Record GitHub and npm acceptance separately. Preserve a rejected or ambiguous stage for inspection and do not silently restage it.

The privileged job only stages via short-lived OIDC and does not approve publication. See [npm staged publishing](https://docs.npmjs.com/staged-publishing/).
