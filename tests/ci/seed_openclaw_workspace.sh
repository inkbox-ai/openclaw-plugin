#!/usr/bin/env bash
# Seed OpenClaw's starter workspace files (without BOOTSTRAP.md) before the first run.
# OpenClaw creates BOOTSTRAP.md, and runs its first-run ritual, only for a brand-new
# workspace; since 2026.11.13 onboarding leaves the starter files to that first run.
set -euo pipefail
workspace="${OPENCLAW_WORKSPACE:-$HOME/.openclaw/workspace}"
package="$(npm root -g)/openclaw"
[[ -d "$package" ]] || package="$(node -p 'require("path").dirname(require.resolve("openclaw/package.json"))')"
templates="$package/docs/reference/templates"
mkdir -p "$workspace"
for name in AGENTS SOUL TOOLS IDENTITY USER HEARTBEAT; do
  target="$workspace/$name.md"
  [[ -e "$target" ]] && continue
  # Drop the docs frontmatter; the body is the starter file.
  awk 'NR==1 && $0=="---"{f=1; next} f && $0=="---"{f=0; next} !f' "$templates/$name.md" >"$target"
  [[ -s "$target" ]] || { echo "::error::empty starter file $name.md" >&2; exit 1; }
done
test ! -e "$workspace/BOOTSTRAP.md"
