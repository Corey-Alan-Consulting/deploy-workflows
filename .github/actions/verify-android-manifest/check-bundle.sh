#!/usr/bin/env bash
# Checks $ARTIFACT (an .aab) carries what Play needs to make crash reports
# readable: the R8 mapping ($REQUIRE_MAPPING, non-empty) and native debug
# symbols for every ABI with libraries ($REQUIRE_NATIVE_SYMBOLS, from
# ndk.debugSymbolLevel / withNativeDebugSymbols).
set -euo pipefail

if [[ "$ARTIFACT" != *.aab ]]; then
  echo "::error::${ARTIFACT}: mapping and symbol checks need an .aab"
  exit 1
fi
if ! entries="$(unzip -Z1 "$ARTIFACT")"; then
  echo "::error::${ARTIFACT} is not a readable zip"
  exit 1
fi
rc=0
MAPPING='BUNDLE-METADATA/com.android.tools.build.obfuscation/proguard.map'
SYMBOLS='BUNDLE-METADATA/com.android.tools.build.debugsymbols'
if [ "${REQUIRE_MAPPING:-false}" = true ]; then
  if ! grep -qx "$MAPPING" <<< "$entries"; then
    echo "::error::${ARTIFACT} has no R8 mapping; is minification on for release?"
    rc=1
  elif [ "$(unzip -p "$ARTIFACT" "$MAPPING" | head -c 1 | wc -c)" -eq 0 ]; then
    echo "::error::${ARTIFACT} has an empty R8 mapping"
    rc=1
  fi
fi
if [ "${REQUIRE_NATIVE_SYMBOLS:-false}" = true ]; then
  # Every module's lib/<abi>/ needs symbols for that ABI, or its crashes stay unreadable.
  abis="$(sed -n 's#^[^/]*/lib/\([^/]*\)/.*#\1#p' <<< "$entries" | sort -u)"
  if ! grep -q "^${SYMBOLS}/." <<< "$entries"; then
    echo "::error::${ARTIFACT} has no native debug symbols; set ndk.debugSymbolLevel (withNativeDebugSymbols)"
    rc=1
  else
    for abi in $abis; do
      if ! grep -q "^${SYMBOLS}/${abi}/." <<< "$entries"; then
        echo "::error::${ARTIFACT} has no native debug symbols for ${abi}"
        rc=1
      fi
    done
  fi
fi
[ "$rc" -ne 0 ] || echo "${ARTIFACT}: bundle metadata checks passed"
exit "$rc"
