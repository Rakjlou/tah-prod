#!/bin/sh
# Prepares a release: installs Node.js in .node/, then the dependencies.
# Runs as the app's user, never as root. Writes only inside the release and a
# temporary directory.
set -eu

NODE_VERSION=26.15.1

cd "$(dirname "$0")/.."

if [ "$(id -u)" -eq 0 ]; then
    echo "build.sh must not run as root" >&2
    exit 1
fi

case "$(uname -m)" in
    x86_64) arch=x64 ;;
    aarch64) arch=arm64 ;;
    *) echo "unsupported architecture: $(uname -m)" >&2; exit 1 ;;
esac

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

archive="node-v$NODE_VERSION-linux-$arch.tar.gz"
url="https://nodejs.org/dist/v$NODE_VERSION"
curl -fsSL --retry 3 -o "$tmp/$archive" "$url/$archive"
curl -fsSL --retry 3 -o "$tmp/SHASUMS256.txt" "$url/SHASUMS256.txt"
(cd "$tmp" && grep " $archive\$" SHASUMS256.txt | sha256sum -c -)

rm -rf .node
mkdir .node
# The C headers are only useful to compile native modules, and there are none
tar -xzf "$tmp/$archive" -C .node --strip-components=1 --exclude="*/include"
PATH="$PWD/.node/bin:$PATH"
export PATH npm_config_cache="$tmp/npm"

npm ci --omit=dev --ignore-scripts --no-audit --no-fund

# Fail the build, not the start, when a dependency is missing.
node -e "import('./src/app.ts').catch((error) => { console.error(error); process.exit(1); })"
