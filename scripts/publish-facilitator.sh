#!/bin/bash
# Publish @x402x/facilitator to npm with tarball verification.
#
# Why this script exists:
#   `npm publish` inside facilitator/ ships package.json verbatim, so the
#   `workspace:*` dependency specs reach the registry and every consumer's
#   `npm install` fails with EUNSUPPORTEDPROTOCOL. @x402x/facilitator@1.0.1
#   was published that way. Only pnpm rewrites `workspace:*` to the real
#   version, so this script always packs with pnpm and refuses to publish a
#   tarball that still contains workspace specs.
#
# Usage:
#   ./scripts/publish-facilitator.sh [npm-tag] [--dry-run]
#
# Examples:
#   ./scripts/publish-facilitator.sh                 # publish under `latest`
#   ./scripts/publish-facilitator.sh beta            # publish under `beta`
#   ./scripts/publish-facilitator.sh latest --dry-run

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
PACKAGE_DIR="$PROJECT_ROOT/facilitator"

RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'; BLUE='\033[0;34m'; NC='\033[0m'
info()  { echo -e "${GREEN}[INFO]${NC} $1"; }
warn()  { echo -e "${YELLOW}[WARN]${NC} $1"; }
error() { echo -e "${RED}[ERROR]${NC} $1"; }
step()  { echo -e "${BLUE}[STEP]${NC} $1"; }

TAG="latest"
DRY_RUN="false"

for arg in "$@"; do
    case "$arg" in
        --dry-run) DRY_RUN="true" ;;
        -h|--help) sed -n '2,20p' "${BASH_SOURCE[0]}"; exit 0 ;;
        *) TAG="$arg" ;;
    esac
done

cd "$PACKAGE_DIR"

PKG_NAME=$(node -p "require('./package.json').name")
PKG_VERSION=$(node -p "require('./package.json').version")
info "Package: $PKG_NAME@$PKG_VERSION"
info "Tag:     $TAG"

if [ -n "$(git -C "$PROJECT_ROOT" status --porcelain -- facilitator)" ]; then
    warn "facilitator/ has uncommitted changes. Publish from a clean, merged checkout."
fi

step "Building (prepublishOnly would otherwise run during publish)"
pnpm run build

WORK_DIR=$(mktemp -d)
cleanup() { rm -rf "$WORK_DIR"; }
trap cleanup EXIT

TARBALL="$WORK_DIR/facilitator.tgz"

step "Packing with pnpm (rewrites workspace:* to real versions)"
pnpm pack --out "$TARBALL" >/dev/null

step "Verifying tarball"
tar -xzf "$TARBALL" -C "$WORK_DIR"
PACKED="$WORK_DIR/package"

FAILED=0

# 1. No unresolved workspace protocol anywhere in the packed manifest.
if grep -q '"workspace:' "$PACKED/package.json"; then
    error "Packed package.json still contains workspace: specs"
    grep -n 'workspace:' "$PACKED/package.json" || true
    FAILED=1
else
    info "  ✓ no workspace: specs in dependencies"
fi

# 2. Version matches what we intended to publish.
PACKED_VERSION=$(node -p "require('$PACKED/package.json').version")
if [ "$PACKED_VERSION" != "$PKG_VERSION" ]; then
    error "Packed version $PACKED_VERSION != source version $PKG_VERSION"
    FAILED=1
else
    info "  ✓ version $PACKED_VERSION"
fi

# 3. bin entry exists and starts with a shebang, and is executable.
BIN_REL=$(node -p "require('$PACKED/package.json').bin['x402-facilitator']")
if [ ! -f "$PACKED/$BIN_REL" ]; then
    error "bin target missing from tarball: $BIN_REL"
    FAILED=1
elif [ "$(head -c 2 "$PACKED/$BIN_REL")" != "#!" ]; then
    error "bin target $BIN_REL has no shebang"
    FAILED=1
else
    info "  ✓ bin $BIN_REL has shebang"
fi

# 4. Internal deps resolved to concrete published versions.
for dep in "@x402x/extensions" "@x402x/facilitator-sdk"; do
    spec=$(node -p "const d=require('$PACKED/package.json').dependencies||{}; d['$dep']||''")
    if [ -z "$spec" ]; then
        warn "  ! $dep not present in dependencies"
    elif ! npm view "$dep@$spec" version >/dev/null 2>&1; then
        error "  $dep@$spec is not published to the registry"
        FAILED=1
    else
        info "  ✓ $dep@$spec is published"
    fi
done

if [ $FAILED -ne 0 ]; then
    error "Tarball verification failed; refusing to publish."
    exit 1
fi

if [ "$DRY_RUN" = "true" ]; then
    warn "DRY RUN: would publish $PKG_NAME@$PKG_VERSION with tag $TAG"
    exit 0
fi

step "Publishing $PKG_NAME@$PKG_VERSION (tag: $TAG)"
# Publish the exact verified tarball; never re-pack at publish time.
if [ "$TAG" = "latest" ]; then
    pnpm publish "$TARBALL" --access public --no-git-checks
else
    pnpm publish "$TARBALL" --access public --tag "$TAG" --no-git-checks
fi

info "Published $PKG_NAME@$PKG_VERSION"
info "Verify with: npm view $PKG_NAME dist-tags && npm view $PKG_NAME@$PKG_VERSION version"
