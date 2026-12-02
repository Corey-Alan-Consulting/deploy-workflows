#!/usr/bin/env bash
# Appends CI=true, EXPO_NO_TELEMETRY=1 and the caller's KEY=VALUE lines
# ($BUILD_ENV) to $GITHUB_ENV, so prebuild and Gradle (which evaluates
# app.config again) see the same variant. Keys that steer the runner, the
# toolchain or signing are refused.
set -euo pipefail

reserved='^(PATH|BASH_ENV|ENV|NODE_OPTIONS|LD_[A-Z_]+|GITHUB_[A-Z_]+|RUNNER_[A-Z_]+|ACTIONS_[A-Z_]+|JAVA_[A-Z_]+|ANDROID_[A-Z_]+|NODE_AUTH_TOKEN)$'
lines=("CI=true" "EXPO_NO_TELEMETRY=1")
while IFS= read -r line || [ -n "$line" ]; do
  [ -n "${line//[[:space:]]/}" ] || continue
  key="${line%%=*}"
  if [[ "$line" != *=* || ! "$key" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]]; then
    echo "::error::env line is not KEY=VALUE: ${key}"
    exit 1
  fi
  if [[ "$key" =~ $reserved ]]; then
    echo "::error::env may not set ${key}"
    exit 1
  fi
  lines+=("$line")
done <<< "${BUILD_ENV:-}"
printf '%s\n' "${lines[@]}" >> "$GITHUB_ENV"
