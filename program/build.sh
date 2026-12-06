#!/usr/bin/env bash
# Builds and tests Lockout inside WSL. Sources are copied to ~/lockout-build so target/ stays off OneDrive.
# The program keypair lives outside the repo. Set PROGRAM_KEYPAIR to its path to build a deployable binary;
# without it the build still works (e.g. to check that this source matches the deployed hash).
#
#   wsl -d Ubuntu-22.04 -- bash -l ./build.sh [build|test]
set -euo pipefail
SRC="$(cd "$(dirname "$0")" && pwd)"
DST="${BUILD_DIR:-$HOME/lockout-build}"
PROGRAM_KEYPAIR="${PROGRAM_KEYPAIR:-}"
mkdir -p "$DST/target/deploy"
rsync -a --delete --exclude target --exclude test-ledger --exclude .anchor "$SRC/" "$DST/"
if [ -n "$PROGRAM_KEYPAIR" ]; then cp "$PROGRAM_KEYPAIR" "$DST/target/deploy/lockout-keypair.json"; fi
cd "$DST"
# Never let a failed build leave an older binary behind that would be copied back as if it were new.
case "${1:-build}" in
  build)  rm -f target/deploy/lockout.so "$SRC/target/deploy/lockout.so" ;;
  devnet) rm -f target/deploy/lockout.so target/deploy/lockout-devnet.so "$SRC/target/deploy/lockout-devnet.so" ;;
esac
case "${1:-build}" in
  # mainnet build: 24h minimum delay. SIMD-0500 turned off deploying SBPF v0-v2, so builds are v3.
  # The IDL is generated separately: it compiles the dev-dependencies (litesvm) on the host, which need
  # Rust 1.97.1, while the pinned toolchain is 1.89. The pin is raised only in the build copy, only for the IDL;
  # the program binary itself is built by platform-tools.
  build)  anchor build --arch v3 --no-idl && mkdir -p target/idl && sed -i "s/^channel = .*/channel = \"1.97.1\"/" rust-toolchain.toml && anchor idl build -o target/idl/lockout.json ;;
  # devnet build (10 min minimum delay) -> target/deploy/lockout-devnet.so
  devnet) anchor build --arch v3 --no-idl -- --features devnet && mv target/deploy/lockout.so target/deploy/lockout-devnet.so ;;
  # Tests load SBPF v3 binaries, the same kind that gets deployed (litesvm 0.18+).
  # Tests run against the devnet constants (10 min delay) so time math stays readable.
  # The test binary goes to target/test-sbf so it never overwrites the deployable .so.
  test)   cargo build-sbf --manifest-path programs/lockout/Cargo.toml --tools-version v1.57 --arch v3 --features devnet --sbf-out-dir target/test-sbf             && cargo build-sbf --manifest-path programs/lockout/Cargo.toml --tools-version v1.57 --arch v3 --sbf-out-dir target/test-sbf-mainnet             && cargo +1.97.1 test -p lockout --features devnet             && cargo +1.97.1 test -p lockout ;;
esac
# Keep the resolved dependency versions with the sources (reproducible builds).
cp Cargo.lock "$SRC/Cargo.lock"
# Copy results back. A mainnet build writes lockout.so, a devnet build only lockout-devnet.so.
if [ "${1:-build}" != test ]; then
  mkdir -p "$SRC/target/deploy" "$SRC/target/idl"
  for f in target/deploy/lockout.so target/deploy/lockout-devnet.so; do
    if [ -f "$f" ]; then cp "$f" "$SRC/target/deploy/"; fi
  done
  cp target/idl/*.json "$SRC/target/idl/" 2>/dev/null || true
fi
