#!/bin/sh
# Usage: plugins/cli/build.sh <out dir>
#   Builds the Command Line plugin folder into <out dir>/cli: the ardia command as scripts/build.sh packs it (bin/ardia,
#   the Bun executable, with bin/ardia-libc.so beside it and libexec/esbuild), plugin.json with its version set and,
#   once plugins/cli/main exists, dist/main.js built from it with npm. The version is $ARDIA_PLUGIN_VERSION, else
#   plugin.json's. Ardia refuses links in a plugin's programs and makes .leases itself, so the folder has neither. Also
#   leaves in <out dir> the command's tarball (ardia-cli-<version>-<platform>.tar.gz) and the folder packed as Ardia's
#   release fetches it (cli-plugin-<version>-<platform>.tar.gz), each with its .sha256.
#   ARDIA_SIGN_CMD, when set, signs the folder before anything is packed: once the folder is complete (plugin.json,
#   dist/main.js, no links) it runs as sh -c "$ARDIA_SIGN_CMD" ardia-sign <out dir>/cli, with the folder as $1, and
#   should sign bin/ardia, bin/ardia-libc.so and libexec/esbuild in place. The build fails if it exits non-zero; after
#   it, the signed ardia must still say the version, and both tarballs and their .sha256 files are packed from the
#   signed folder, with the same layout as without it.
#   ARDIA_SIGNED_FROM=<folder> builds nothing: it packs both tarballs from a plugin folder signed elsewhere (the
#   release's signing job), after checking it has no links, its plugin.json carries the version, and its ardia and
#   ardia-core say the version with one build id. ARDIA_BUN_ONLY=1 ships the Bun executable alone as bin/ardia.
set -eu

case "${1:-}" in ''|-h|--help) sed -n '2,16s/^# \{0,1\}//p' "$0"; exit 0 ;; esac

here=$(cd "$(dirname "$0")" && pwd)
out=$(mkdir -p "$1" && cd "$1" && pwd)
version=${ARDIA_PLUGIN_VERSION:-$(sed -n 's/^ *"version": *"\([^"]*\)".*/\1/p' "$here/plugin.json" | head -n 1)}

build_manifest_v2_main() {
  dest=$1
  [ -d "$here/main" ] || return 0
  (cd "$here/main" && npm ci --ignore-scripts --no-audit --no-fund --silent && npm run --silent build)
  mkdir -p "$dest/dist"
  cp "$here/main/dist/main.js" "$dest/dist/main.js"
}

case $(uname -s) in Darwin) platform=macos-arm64 ;; *) platform=linux-x64 ;; esac
tarball="$out/ardia-cli-$version-$platform.tar.gz"
packed="cli-plugin-$version-$platform.tar.gz"

pack_plugin() {
  case $(uname -s) in
    Darwin) (cd "$out" && COPYFILE_DISABLE=1 tar --no-mac-metadata -czf "$packed" cli) ;;
    *) (cd "$out" && tar --sort=name --owner=0 --group=0 --numeric-owner -czf "$packed" cli) ;;
  esac
  (cd "$out" && { command -v sha256sum >/dev/null && sha256sum "$packed" || shasum -a 256 "$packed"; } >"$packed.sha256")
}

check_versions() {
  [ "$("$1/bin/ardia" --version)" = "ardia $version" ] || { echo "build.sh: the built ardia doesn't say $version" >&2; exit 1; }
  [ ! -e "$1/bin/ardia-core" ] || [ "$("$1/bin/ardia-core" --version)" = "ardia $version" ] || { echo "build.sh: the built ardia-core doesn't say $version" >&2; exit 1; }
}

if [ -n "${ARDIA_SIGNED_FROM:-}" ]; then
  [ -z "${ARDIA_SIGN_CMD:-}" ] || { echo "build.sh: ARDIA_SIGNED_FROM packs a folder already signed, so ARDIA_SIGN_CMD can't be set with it" >&2; exit 64; }
  signed=$(cd "$ARDIA_SIGNED_FROM" && pwd)
  [ -f "$signed/plugin.json" ] || { echo "build.sh: $signed isn't a plugin folder (no plugin.json)" >&2; exit 1; }
  grep -q "\"version\": \"$version\"" "$signed/plugin.json" || { echo "build.sh: the plugin.json in $signed doesn't carry $version" >&2; exit 1; }
  links=$(find "$signed" -type l | head -n 5)
  [ -z "$links" ] || { echo "build.sh: the signed folder has links, which Ardia refuses: $links" >&2; exit 1; }
  stage=$(mktemp -d "${TMPDIR:-/tmp}/ardia-cli-signed.XXXXXX")
  trap 'rm -rf "$stage"' EXIT
  cp -pR "$signed" "$stage/cli"
  dest="$out/cli"
  rm -rf "$dest" "$tarball" "$tarball.sha256" "$out/$packed" "$out/$packed.sha256"
  cp -pR "$stage/cli" "$dest"
  check_versions "$dest"
  "$here/scripts/build.sh" "$version" "$out" --from "$dest" >/dev/null
  pack_plugin
  echo "$dest"
  exit 0
fi

"$here/scripts/build.sh" "$version" "$out"

work=$(mktemp -d "${TMPDIR:-/tmp}/ardia-cli-plugin.XXXXXX")
trap 'rm -rf "$work"' EXIT
tar -xzf "$tarball" -C "$work"
dest="$out/cli"
rm -rf "$dest"
mv "$work/ardia-cli-$version" "$dest"
rmdir "$dest/.leases"
sed "s/^\( *\"version\": *\)\"[^\"]*\"/\1\"$version\"/" "$here/plugin.json" | grep -v '"\$schema"' >"$dest/plugin.json"
build_manifest_v2_main "$dest"
if [ -n "${ARDIA_SIGN_CMD:-}" ]; then
  rm -f "$tarball" "$tarball.sha256" "$out/$packed" "$out/$packed.sha256"
fi
links=$(find "$dest" -type l | head -n 5)
[ -z "$links" ] || { echo "build.sh: Ardia copies a plugin's programs without links, and these are links: $links" >&2; exit 1; }
if [ -n "${ARDIA_SIGN_CMD:-}" ]; then
  [ -e "$dest/bin/ardia-core" ] || { echo "build.sh: a signed build ships ardia and ardia-core, and this one was built --bun-only" >&2; exit 1; }
  sh -c "$ARDIA_SIGN_CMD" ardia-sign "$dest" || { echo "build.sh: ARDIA_SIGN_CMD failed on $dest" >&2; exit 1; }
  links=$(find "$dest" -type l | head -n 5)
  [ -z "$links" ] || { echo "build.sh: after ARDIA_SIGN_CMD, the plugin folder has links, which Ardia refuses: $links" >&2; exit 1; }
fi
check_versions "$dest"
[ -z "${ARDIA_SIGN_CMD:-}" ] || "$here/scripts/build.sh" "$version" "$out" --from "$dest" >/dev/null
pack_plugin
echo "$dest"
