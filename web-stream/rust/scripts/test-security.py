#!/usr/bin/env python3
"""Regression tests for rejecting tampered inputs before executing build code."""
import hashlib
import importlib.util
import io
import json
import pathlib
import tarfile
import tempfile
import unittest
from unittest.mock import patch

ROOT = pathlib.Path(__file__).resolve().parent


def load(name, filename):
    spec = importlib.util.spec_from_file_location(name, ROOT / filename)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


dependencies = load("dependencies", "check-dependencies.py")
bootstrap = load("bootstrap", "bootstrap.py")


class SecurityPolicyTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.root = pathlib.Path(self.temporary.name)
        self.source = self.root / "registry/src/test/demo-1.0.0"
        self.source.mkdir(parents=True)
        (self.root / "registry/cache/test").mkdir(parents=True)
        self.archive = self.root / "registry/cache/test/demo-1.0.0.crate"
        self.files = {"Cargo.toml": b'[package]\nname="demo"\nversion="1.0.0"\nbuild=false\n', "src/lib.rs": b"pub fn value() -> u8 { 7 }\n"}

    def tearDown(self):
        self.temporary.cleanup()

    def package(self):
        with tarfile.open(self.archive, "w:gz") as archive:
            for name, data in self.files.items():
                info = tarfile.TarInfo("demo-1.0.0/" + name)
                info.size = len(data)
                archive.addfile(info, io.BytesIO(data))
                path = self.source / name
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_bytes(data)
        return {"name": "demo", "version": "1.0.0", "source": dependencies.REGISTRY,
                "checksum": hashlib.sha256(self.archive.read_bytes()).hexdigest()}

    def test_modified_extracted_source_is_rejected(self):
        package = self.package()
        dependencies.check_package(package, self.root, {}, False)
        (self.source / "src/lib.rs").write_bytes(b"malicious replacement")
        with self.assertRaisesRegex(ValueError, "source differs"):
            dependencies.check_package(package, self.root, {}, False)

    def test_unapproved_build_script_is_rejected(self):
        self.files["Cargo.toml"] = self.files["Cargo.toml"].replace(b"build=false", b'build="build.rs"')
        self.files["build.rs"] = b"fn main() {}"
        package = self.package()
        with self.assertRaisesRegex(ValueError, "explicit approval"):
            dependencies.check_package(package, self.root, {}, False)

    def test_newly_added_source_file_is_rejected(self):
        package = self.package()
        (self.source / "unexpected.rs").write_text("injected code")
        with self.assertRaisesRegex(ValueError, "unexpected source"):
            dependencies.check_package(package, self.root, {}, False)

    def test_lockfile_archive_checksum_is_enforced(self):
        package = self.package()
        self.archive.write_bytes(b"tampered archive")
        with self.assertRaisesRegex(ValueError, "archive differs"):
            dependencies.check_package(package, self.root, {}, False)

    def test_registry_yank_and_age_are_enforced_even_for_locked_versions(self):
        package = self.package()
        for yanked, published, expected in [(True, "2020-01-01T00:00:00Z", "yanked"),
                                            (False, "2999-01-01T00:00:00Z", "seven days")]:
            body = json.dumps({"version": {"checksum": package["checksum"], "yanked": yanked, "created_at": published}}).encode()
            with patch.object(dependencies.urllib.request, "urlopen", return_value=io.BytesIO(body)):
                with self.assertRaisesRegex(ValueError, expected):
                    dependencies.check_package(package, self.root, {}, True)

    def test_unverified_tool_archive_never_reaches_extraction(self):
        destination = self.root / "tool.tar.gz"
        destination.write_bytes(b"tampered release")
        with self.assertRaisesRegex(ValueError, "SHA-256 mismatch"):
            bootstrap.verified_download({"url": "https://github.com/official/tool.tar.gz", "sha256": "0" * 64}, self.root)


if __name__ == "__main__":
    unittest.main()
