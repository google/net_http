#!/usr/bin/env python3
"""Check lockfile sources, cached bytes, executable build code, and release age."""
import argparse
import concurrent.futures
import datetime
import hashlib
import json
import pathlib
import re
import tarfile
import tomllib
import urllib.request

ROOT = pathlib.Path(__file__).resolve().parents[1]
REGISTRY = "registry+https://github.com/rust-lang/crates.io-index"


def check_package(package, cargo_home, approvals, online):
    name, version = package["name"], package["version"]
    key = f"{name}@{version}"
    if package.get("source") != REGISTRY or not re.fullmatch(r"[a-zA-Z0-9_-]+", name):
        raise ValueError(f"unapproved dependency source: {key}")
    checksum = package.get("checksum", "")
    if not re.fullmatch(r"[0-9a-f]{64}", checksum):
        raise ValueError(f"missing SHA-256: {key}")
    archives = list((cargo_home / "registry/cache").glob(f"*/{name}-{version}.crate"))
    sources = list((cargo_home / "registry/src").glob(f"*/{name}-{version}"))
    if len(archives) != 1 or len(sources) != 1:
        raise ValueError(f"fetch the locked dependency into a dedicated CARGO_HOME: {key}")
    archive, source = archives[0], sources[0]
    with archive.open("rb") as stream:
        if hashlib.file_digest(stream, "sha256").hexdigest() != checksum:
            raise ValueError(f"archive differs from Cargo.lock: {key}")
    # Compare extracted source to the locked archive, not to editable Cargo
    # checksum metadata. Reject extra files and links before any build executes.
    expected = set()
    with tarfile.open(archive) as stream:
        for member in stream:
            parts = pathlib.PurePosixPath(member.name).parts
            if not parts or parts[0] != f"{name}-{version}" or ".." in parts:
                raise ValueError(f"invalid archive path: {key}")
            if member.isdir():
                continue
            if not member.isfile():
                raise ValueError(f"non-regular dependency file: {key}")
            relative = pathlib.Path(*parts[1:])
            expected.add(relative)
            path = source / relative
            if path.is_symlink() or not path.is_file():
                raise ValueError(f"missing/linked source file: {key}/{relative}")
            with stream.extractfile(member) as original, path.open("rb") as local:
                if hashlib.file_digest(original, "sha256").digest() != hashlib.file_digest(local, "sha256").digest():
                    raise ValueError(f"source differs from locked archive: {key}/{relative}")
    actual = {p.relative_to(source) for p in source.rglob("*") if not p.is_dir()}
    if actual - expected - {pathlib.Path(".cargo-ok"), pathlib.Path(".cargo-checksum.json")}:
        raise ValueError(f"unexpected source files: {key}")
    manifest = tomllib.loads((source / "Cargo.toml").read_text())
    executable = bool(manifest["package"].get("build") or manifest.get("lib", {}).get("proc-macro"))
    if executable:
        approval = approvals.get(key)
        if not approval or approval.get("checksum") != checksum or not approval.get("reason"):
            raise ValueError(f"build script/procedural macro needs explicit approval: {key}")
    if online:
        url = f"https://crates.io/api/v1/crates/{name}/{version}"
        request = urllib.request.Request(url, headers={"User-Agent": "web-stream-dependency-policy"})
        with urllib.request.urlopen(request, timeout=60) as response:
            release = json.load(response)["version"]
        published = datetime.datetime.fromisoformat(release["created_at"].replace("Z", "+00:00"))
        if release.get("checksum") != checksum or release.get("yanked"):
            raise ValueError(f"registry checksum mismatch or yanked release: {key}")
        if datetime.datetime.now(datetime.timezone.utc) - published < datetime.timedelta(days=7):
            raise ValueError(f"release is less than seven days old: {key}")
    return executable


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cargo-home", type=pathlib.Path, required=True)
    parser.add_argument("--online", action="store_true", help="also check current registry release age/yank status")
    parser.add_argument("--policy-only", action="store_true", help="check project policy before invoking Cargo")
    args = parser.parse_args()
    config = tomllib.loads((ROOT / ".cargo/config.toml").read_text())
    if config != {"registry": {"global-min-publish-age": "7 days"}, "resolver": {"incompatible-publish-age": "deny"}}:
        raise ValueError("Cargo configuration changed; review wrappers, source replacement, and cooldown policy")
    pins = json.loads((ROOT / "security/toolchains.json").read_text())
    toolchain = tomllib.loads((ROOT / "rust-toolchain.toml").read_text())["toolchain"]
    if toolchain["channel"] != pins["rust_version"]:
        raise ValueError("Rust version and artifact pins disagree")
    if (ROOT / "verification/lean-toolchain").read_text().strip() != f"leanprover/lean4:v{pins['lean_version']}":
        raise ValueError("Lean version and artifact pins disagree")
    manifest = tomllib.loads((ROOT / "Cargo.toml").read_text())
    for table in ["dependencies", "dev-dependencies", "build-dependencies"]:
        for name, dependency in manifest.get(table, {}).items():
            version = dependency if isinstance(dependency, str) else dependency.get("version", "")
            if not version.startswith("=") or (isinstance(dependency, dict) and any(k in dependency for k in ["git", "path", "registry"])):
                raise ValueError(f"direct dependency must have an exact crates.io version: {name}")
    packages = tomllib.loads((ROOT / "Cargo.lock").read_text())["package"]
    packages = [p for p in packages if not (p["name"] == manifest["package"]["name"]
                and p["version"] == manifest["package"]["version"] and "source" not in p)]
    if any(p.get("source") != REGISTRY or not re.fullmatch(r"[0-9a-f]{64}", p.get("checksum", "")) for p in packages):
        raise ValueError("lockfile contains an unapproved source or missing checksum")
    if args.policy_only:
        print("Project/toolchain/source policy checked before invoking Cargo")
        return
    approvals = json.loads((ROOT / "security/build-approvals.json").read_text())
    with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
        results = list(pool.map(lambda p: check_package(p, args.cargo_home, approvals, args.online), packages))
    if set(approvals) - {f"{p['name']}@{p['version']}" for p in packages}:
        raise ValueError("stale build-code approvals; remove them during dependency updates")
    print(f"Verified {len(packages)} dependency archives/sources, {sum(results)} build-code approvals"
          + (", registry release ages/yank status" if args.online else "; release ages not checked offline"))


if __name__ == "__main__":
    main()
