"""Retrieve a public GitHub release tarball and bind it to owner-approved inputs."""
import base64
import hashlib
import io
import json
import os
from pathlib import Path, PurePosixPath
import re
import subprocess
import sys
import tarfile

REPO = "netspan-ltd/gsd-relay"
PACKAGE = "@netspan/gsd-relay"


def require(condition, message):
    if not condition:
        raise ValueError(message)


def git(*args):
    return subprocess.check_output(["git", *args], timeout=15)


def gh(route, accept="application/vnd.github+json"):
    return subprocess.check_output(["gh", "api", "--hostname", "github.com",
                                    "-H", f"Accept: {accept}", route], timeout=30)


def load_approval(env):
    context = {
        "GITHUB_REPOSITORY": REPO,
        "GITHUB_REPOSITORY_ID": "1517262752",
        "GITHUB_EVENT_NAME": "workflow_dispatch",
        "GITHUB_REF": "refs/heads/main",
        "GITHUB_REF_PROTECTED": "true",
        "GITHUB_RUN_ATTEMPT": "1",
        "GITHUB_WORKFLOW_REF": f"{REPO}/.github/workflows/publish-npm.yml@refs/heads/main",
    }
    require(all(env.get(key) == value for key, value in context.items()), "Unapproved workflow context")
    approval = json.loads(env["NPM_RELEASE_APPROVAL"])
    formats = {
        "version": r"(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)",
        "tagOid": r"[a-f0-9]{40}",
        "commit": r"[a-f0-9]{40}",
        "tree": r"[a-f0-9]{40}",
        "assetId": r"[1-9][0-9]{0,19}",
        "archiveSha256": r"[a-f0-9]{64}",
        "integrity": r"sha512-[A-Za-z0-9+/]{86}==",
        "inventorySha256": r"[a-f0-9]{64}",
    }
    require(set(approval) == set(formats) and all(
        isinstance(approval[key], str) and re.fullmatch(pattern, approval[key])
        for key, pattern in formats.items()
    ), "Malformed release approval")
    require(env.get("GITHUB_SHA") == approval["commit"], "Dispatch commit differs from approval")
    return approval


def verify_archive(archive_bytes, approval):
    require(hashlib.sha256(archive_bytes).hexdigest() == approval["archiveSha256"], "Archive digest mismatch")
    integrity = "sha512-" + base64.b64encode(hashlib.sha512(archive_bytes).digest()).decode("ascii")
    require(integrity == approval["integrity"], "npm integrity mismatch")

    manifest_bytes = git("show", "HEAD:package.json")
    manifest = json.loads(manifest_bytes)
    require(manifest["name"] == PACKAGE and manifest["version"] == approval["version"],
            "Unapproved package name or version")
    require(manifest["bin"] == {"gsd-relay": "bin/gsd-relay.js"} and "scripts" not in manifest,
            "Unexpected executable or lifecycle scripts")
    require(manifest["publishConfig"] == {"registry": "https://registry.npmjs.org/", "access": "public"},
            "Unexpected package registry or access")
    paths = set(manifest["files"]) | {"package.json"}
    inventory = {}
    with tarfile.open(fileobj=io.BytesIO(archive_bytes), mode="r:gz") as archive:
        for member in archive:
            path = member.name.removeprefix("package/")
            parsed = PurePosixPath(path)
            require(member.name == f"package/{path}" and path == parsed.as_posix()
                    and not parsed.is_absolute() and ".." not in parsed.parts
                    and path in paths and path not in inventory and member.isfile(),
                    "Unexpected archive member")
            mode = git("ls-tree", "HEAD", "--", path).split()[0]
            require(mode in (b"100644", b"100755") and member.mode == int(mode[-3:], 8),
                    "Archive mode differs from the release tree")
            data = archive.extractfile(member).read()
            require(data == git("show", f"HEAD:{path}"), "Archive bytes differ from the release tree")
            inventory[path] = f"{member.mode:04o}\t{hashlib.sha256(data).hexdigest()}\t{path}\n"
    require(set(inventory) == paths, "Archive inventory is incomplete")
    canonical = "".join(inventory[path] for path in sorted(inventory)).encode("utf-8")
    require(hashlib.sha256(canonical).hexdigest() == approval["inventorySha256"], "Approved inventory mismatch")


def run(output):
    approval = load_approval(os.environ)
    commit, tree = git("rev-parse", "HEAD", "HEAD^{tree}").decode().splitlines()
    require((commit, tree) == (approval["commit"], approval["tree"]), "Checkout commit or tree mismatch")
    tag = f"v{approval['version']}"
    prefix = f"repos/{REPO}"
    ref = json.loads(gh(f"{prefix}/git/ref/tags/{tag}"))
    require(ref["object"]["type"] == "tag" and ref["object"]["sha"] == approval["tagOid"],
            "Release tag identity mismatch")
    annotated = json.loads(gh(f"{prefix}/git/tags/{approval['tagOid']}"))
    require(annotated["tag"] == tag and annotated["object"]["type"] == "commit"
            and annotated["object"]["sha"] == commit, "Release tag target mismatch")
    release = json.loads(gh(f"{prefix}/releases/tags/{tag}"))
    require(release["tag_name"] == tag and release["draft"] is False and release["prerelease"] is False,
            "Expected a published stable GitHub release")
    name = f"netspan-gsd-relay-{approval['version']}.tgz"
    [asset] = [asset for asset in release["assets"] if asset["name"] == name]
    require(str(asset["id"]) == approval["assetId"] and asset["state"] == "uploaded"
            and 0 < asset["size"] < 5_000_000, "Release asset identity or size mismatch")
    if asset.get("digest"):
        require(asset["digest"] == f"sha256:{approval['archiveSha256']}", "GitHub asset digest mismatch")
    archive = gh(f"{prefix}/releases/assets/{approval['assetId']}", "application/octet-stream")
    require(len(archive) == asset["size"], "Release asset download is incomplete")
    verify_archive(archive, approval)
    with Path(output).open("xb") as file:
        file.write(archive)
    print(f"Verified {PACKAGE}@{approval['version']} against approved release archive and source tree")


if __name__ == "__main__":
    try:
        run(sys.argv[1])
    except (OSError, ValueError, KeyError, TypeError, IndexError, tarfile.TarError, subprocess.SubprocessError) as error:
        sys.exit(f"Release verification failed: {error}")
