#!/usr/bin/env python3
"""Download and verify pinned tools. Never execute an unverified download."""
import argparse
import hashlib
import json
import pathlib
import platform
import shutil
import subprocess
import tarfile
import urllib.parse
import urllib.request

ROOT = pathlib.Path(__file__).resolve().parents[1]


def verified_download(artifact, cache):
    url = artifact["url"]
    parsed = urllib.parse.urlsplit(url)
    if parsed.scheme != "https" or parsed.hostname not in {"static.rust-lang.org", "github.com"}:
        raise ValueError("unapproved tool source")
    destination = cache / pathlib.PurePosixPath(parsed.path).name
    expected = artifact["sha256"]
    if not destination.exists():
        temporary = destination.with_suffix(destination.suffix + ".partial")
        with urllib.request.urlopen(url, timeout=120) as response, temporary.open("wb") as output:
            shutil.copyfileobj(response, output)
        temporary.replace(destination)
    with destination.open("rb") as source:
        actual = hashlib.file_digest(source, "sha256").hexdigest()
    if actual != expected:
        raise ValueError(f"SHA-256 mismatch for {destination.name}; refusing extraction/execution")
    return destination


def extract(archive, destination):
    destination.mkdir(parents=True, exist_ok=True)
    if archive.name.endswith(".tar.zst"):
        # The compressed artifact has already been verified. tarfile's data
        # filter also rejects paths and links escaping the extraction root.
        process = subprocess.Popen(["zstd", "-dc", str(archive)], stdout=subprocess.PIPE)
        try:
            with tarfile.open(fileobj=process.stdout, mode="r|") as source:
                source.extractall(destination, filter="data")
        finally:
            process.stdout.close()
        if process.wait() != 0:
            raise RuntimeError("zstd failed")
    else:
        with tarfile.open(archive) as source:
            source.extractall(destination, filter="data")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--prefix", type=pathlib.Path, default=ROOT / ".tools")
    parser.add_argument("--cache", type=pathlib.Path)
    parser.add_argument("--download-only", action="store_true")
    args = parser.parse_args()
    if platform.system() != "Linux" or platform.machine() != "x86_64":
        parser.error("reviewed artifact pins currently cover Linux x86_64 only")
    pins = json.loads((ROOT / "security/toolchains.json").read_text())
    prefix = args.prefix.resolve()
    cache = (args.cache or prefix / "downloads").resolve()
    cache.mkdir(parents=True, exist_ok=True)
    # Verify every artifact before unpacking/installing any tool.
    archives = [(a, verified_download(a, cache)) for a in pins["artifacts"]]
    if args.download_only:
        return
    for artifact, archive in archives:
        unpacked = prefix / "unpacked" / artifact["name"]
        extract(archive, unpacked)
        children = list(unpacked.iterdir())
        if len(children) != 1 or not children[0].is_dir():
            raise ValueError("unexpected release archive layout")
        directory = children[0]
        if artifact["name"] in {"lean", "cargo-deny"}:
            target = prefix / artifact["name"]
            if target.exists():
                shutil.rmtree(target)
            shutil.copytree(directory, target, symlinks=True)
        else:
            expected = {"rustc": "rustc", "cargo": "cargo",
                        "rust-std": "rust-std-x86_64-unknown-linux-gnu",
                        "rustfmt": "rustfmt-preview", "clippy": "clippy-preview"}
            component = expected[artifact["name"]]
            if (directory / "components").read_text().splitlines() != [component]:
                raise ValueError("unexpected Rust release components")
            # Rust distributions are relocatable. Copy their verified payloads;
            # never run the release's install.sh or downloaded executables here.
            target = prefix / "rust"
            target.mkdir(parents=True, exist_ok=True)
            for entry in (directory / component).iterdir():
                if entry.name == "manifest.in":
                    continue
                if entry.is_dir():
                    shutil.copytree(entry, target / entry.name, dirs_exist_ok=True, symlinks=True)
                else:
                    shutil.copy2(entry, target / entry.name, follow_symlinks=False)
        shutil.rmtree(unpacked)
    print(f"Verified tools installed under {prefix}")


if __name__ == "__main__":
    main()
