#!/usr/bin/env bash
# Writes the path of $ARTIFACT's decoded manifest to $GITHUB_OUTPUT
# (`manifest`). .aab: bundletool (pinned jar, checksum verified) into
# $RUNNER_TEMP; .apk: apkanalyzer, likewise; .xml: used as is.
set -euo pipefail

if [ ! -f "$ARTIFACT" ]; then
  echo "::error::${ARTIFACT} not found"
  exit 1
fi
case "$ARTIFACT" in
  *.xml)
    out="$ARTIFACT"
    ;;
  *.aab)
    out="$(mktemp "$RUNNER_TEMP/manifest.XXXXXX")"
    jar="$RUNNER_TEMP/bundletool-${BUNDLETOOL_VERSION}.jar"
    if [ ! -f "$jar" ]; then
      curl -fsSL --retry 3 -o "$jar.part" \
        "https://github.com/google/bundletool/releases/download/${BUNDLETOOL_VERSION}/bundletool-all-${BUNDLETOOL_VERSION}.jar"
      echo "${BUNDLETOOL_SHA256}  $jar.part" | sha256sum -c --quiet
      mv "$jar.part" "$jar"
    fi
    java -jar "$jar" dump manifest --bundle "$ARTIFACT" > "$out"
    ;;
  *.apk)
    out="$(mktemp "$RUNNER_TEMP/manifest.XXXXXX")"
    tool="$(command -v apkanalyzer || true)"
    if [ -z "$tool" ] && [ -n "${ANDROID_HOME:-}" ]; then
      tool="$(find "$ANDROID_HOME/cmdline-tools" -path '*/bin/apkanalyzer' -type f 2>/dev/null | sort | tail -n 1)"
    fi
    if [ -z "$tool" ]; then
      echo "::error::apkanalyzer not found; run android-actions/setup-android first"
      exit 1
    fi
    "$tool" manifest print "$ARTIFACT" > "$out"
    ;;
  *)
    echo "::error::${ARTIFACT}: expected an .aab, .apk or .xml"
    exit 1
    ;;
esac

if [ ! -s "$out" ]; then
  echo "::error::decoded manifest of ${ARTIFACT} is empty"
  exit 1
fi
echo "manifest=$out" >> "$GITHUB_OUTPUT"
