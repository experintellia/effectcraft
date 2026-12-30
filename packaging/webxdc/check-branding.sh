#!/usr/bin/env bash
# Fails when a built .xdc carries upstream's ArtCraft logo, Discord or website links, or lacks the
# licence files that go with every copy. package.sh runs it on every build, so a merge from upstream
# that brings the branding back can't ship (docs/fork-patches.md says what the fork removed and why).
#
# Usage: packaging/webxdc/check-branding.sh <app.xdc>
#
# Plain-text credit ("by the ArtCraft team", copyright lines, NOTICE) is allowed and not checked.
set -euo pipefail
export LC_ALL=C
XDC="${1:?usage: check-branding.sh <app.xdc>}"
[ -f "$XDC" ] || { echo "error: $XDC not found" >&2; exit 1; }
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
unzip -q "$XDC" -d "$TMP"
# The wasm travels gzipped: look inside it too.
find "$TMP" -name '*.gz' -exec gunzip {} +
fail=0

# refuse <what> <grep options and pattern>: no file, in name or content, may match.
refuse() {
  local what="$1" hits
  shift
  hits=$(cd "$TMP" && { grep -rlai "$@" . || true; find . -type f | grep -ai "$@" || true; } | sort -u)
  if [ -n "$hits" ]; then
    echo "FAIL: $what in: $(echo "$hits" | tr '\n' ' ')" >&2
    fail=1
  else
    echo "ok: no $what"
  fi
  return
}

refuse "getartcraft.com link" -F 'getartcraft.com'
refuse "ArtCraft Discord link" -E 'discord\.(gg|com/invite)/artcraft'
refuse "ArtCraft logo file name" -E 'artcraft-(logo|mark)'
# The outline of the "A" mark, in each of upstream's logo and mark SVGs.
refuse "ArtCraft logo (SVG)" -F 'M104.28,49.49L81.55,0h-31.23'
# 12 bytes of image data from each of upstream's PNGs: logo-white, logo, mark-black, mark.
refuse "ArtCraft logo (PNG)" -P '\x61\x32\x10\x6c\xab\x25\xb5\xa4\xeb\xaa\x4a\x70|\x80\xc4\x06\xb0\x01\x5c\xd7\x18\x32\x69\x49\x67|\xb2\x9b\x5b\xbd\x0c\x01\x3c\x8f\x0c\x80\x38\x77|\x9f\x84\xea\x67\xfd\x5c\xd7\x18\xfb\x55\x92\x9d'

for f in LICENSE-MIT LICENSE-APACHE NOTICE ATTRIBUTION.md ICON-LICENSES.txt OFL-Inter.txt OFL-JetBrainsMono.txt OFL-NotoSansSymbols2.txt OFL-NotoSerif.txt; do
  if [ -s "$TMP/$f" ]; then echo "ok: $f included"; else echo "FAIL: $f missing" >&2; fail=1; fi
done

[ "$fail" -eq 0 ] || { echo "error: $XDC failed the branding and licence check" >&2; exit 1; }
echo "$XDC passed the branding and licence check"
