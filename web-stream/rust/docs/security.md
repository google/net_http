# Dependency and toolchain supply-chain policy

## Trust boundary

Rust memory safety does not stop malicious compile-time or runtime code.
Dependencies, test tools, build scripts, procedural macros, native compilers,
Lean, and CI actions are all executable inputs. Checks here reduce exposure;
they do not certify arbitrary dependencies as benign.

The host OS, Python standard library/TLS roots, archive decompressor, container
engine or namespace implementation, and initial checkout/review are trusted.
The local namespace runner uses the host C compiler and libraries; CI pins those
through the complete Rust build image digest. This does not promise bit-for-bit
reproducible binaries across hosts.

## Pinned tools and provenance

`security/toolchains.json` fixes complete URLs and SHA-256 values for Rust 1.100.0
(compiler, std, Cargo, rustfmt, Clippy), Lean 4.33.0, and cargo-deny 0.22.3, plus
the official Rust OCI build image manifest digest. `rust-toolchain.toml` and
`verification/lean-toolchain` name the same versions.

Initial Rust hashes came from the official release manifest
`https://static.rust-lang.org/dist/channel-rust-1.100.0.toml`, whose SHA-256 was
`3051e859570f64a8c5acb9d09e87425db52c7d97287c67e8f6d57d7d34ef9258`.
Lean and cargo-deny hashes came from the `digest` fields of their official
GitHub release assets. The image digest came from the Docker Hub official
`library/rust` tag metadata. These are reviewed pins obtained over HTTPS, not an
independent signature or transparency-log verification. Compromise of an upstream
release before the pins were reviewed remains a risk.

`bootstrap.py` uses Python's standard library and verifies every download before
installing any tool. It extracts with the safe tar data filter and copies the
relocatable tool payloads without running their installers or binaries. It installs
under a local prefix, and does not fetch rustup, elan, a moving `stable` toolchain,
mathlib, Aeneas, or third-party shell installers. Lean imports only its bundled
`Std`; no Lake dependency resolution or external tactic packages are involved.

Review tool URL/hash changes together with release provenance, release notes,
known advisories, supported platform, and any newly required build tools.
Refresh pins for security fixes rather than leaving tools permanently frozen.
The workflow's checkout action is pinned to an official full commit SHA and
does not persist repository credentials.

## Dependencies before compilation

`Cargo.lock` is committed, including transitive dependencies and archive hashes.
All direct dependencies have exact versions and only crates.io is allowed.
Development dependencies such as proptest receive the same checks as runtime
dependencies. Optional dependency features are limited explicitly where useful.

Before invoking Cargo, the static policy gate checks project Cargo configuration,
direct dependency pins, lockfile sources, and tool version consistency. The CI
acquisition step then runs `cargo fetch --locked` in the pinned container with
network access, an empty inherited environment, a dedicated Cargo home, and no
host credentials, without compiling dependencies. Then:

1. `check-dependencies.py` rejects unapproved sources/configuration and compares
   every extracted source file to its hash-locked crate archive. Unexpected
   files/links are rejected; editable `.cargo-checksum.json` is not its authority.
2. `security/build-approvals.json` explicitly allows each build script/procedural
   macro by package version and complete package checksum, with its purpose.
   New versions require a fresh entry. This is an execution allowlist, not an
   independent security audit of all code in the crate.
3. Its online mode checks current registry checksum, yank status, and a seven-day
   minimum release age for **all** locked dependencies. This catches a lockfile
   containing a new version even though Cargo's resolver cooldown exempts versions
   already in a lockfile. Registry errors fail the check. There are currently no
   age exceptions; urgent fixes require an explicit reviewed policy change.
4. Pinned cargo-deny checks advisories, sources, licenses, and dependency bans,
   using current RustSec advisory data. Advisory data is intentionally refreshed
   rather than frozen, since a frozen database misses newly reported problems.

No registry credential is needed for public dependencies. The advisory check
does not compile the application or install arbitrary Cargo subcommands.
RustSec checks recognize reported issues, not all malicious code. A weekly CI
run rechecks the unchanged lockfile against current registry/advisory data.
The currently duplicated windows-sys versions are a warning from transitive
platform support, not an advisory exemption.

## Executing builds and proofs

Use the namespace runner or the CI container. The local runner clears inherited
environment variables and creates user, mount, PID, and network namespaces,
with an isolated root containing only read-only `/usr`, tools, and source; a
writable disposable build/cache directory; minimal devices; and its own `/proc`.
It drops all capability bounding/inheritable/ambient sets before executing build
commands and sets no-new-privileges, so namespace-root cannot remount inputs
writable. Only loopback is configured. Host home directories, credential agents, cloud
credentials, and Docker sockets are not mounted. Namespace failures are fatal.

CI uses a digest-pinned container, no external networking, no capabilities,
`no-new-privileges`, a non-root user, resource limits, and read-only source/tools.
`env -i` removes image/default job environment variables from the build commands.
All compilation, procedural macros, PBT, Lean proofs, and Rust/Lean model
comparison run there with `--frozen`. Cargo offline mode alone is not a network
sandbox. Never pass publishing credentials into this environment.
`check-isolation.sh` checks effective capabilities, no-new-privileges, input
write rejection, credential/socket exposure, and external IPv4 routes before
compilation. Sources are rechecked after advisory tooling before build-cache copy.

Each run receives a private writable Cargo cache copied from inspected inputs.
The build can alter its own copy but not the acquisition cache or another job.
Do not restore untrusted target/compiler caches across trust boundaries.

## Updating inputs

Use the pinned Cargo to update a selected dependency, review `Cargo.toml` and the
entire lockfile change, fetch the new sources, and inspect new/changed build code
before updating allowlist entries. Run the online policy and cargo-deny checks,
then the isolated test/proof suite. Do not merge automated version updates solely
because tests pass. Review changes to the checkers, workflow, and pins as security
policy changes too; a PR that can replace its own policy needs human review.

The policy gate has regression tests for source/archive modification, extra source
files, unapproved build scripts, yanked/new releases, and unverified tool artifacts.
