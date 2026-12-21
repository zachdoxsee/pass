#!/bin/sh
# Sets up Pass on this Mac: checks Node and git, fetches the one dependency,
# and adds the plugin to Claude. Run it from the cloned folder, or through the
# one line in the README. It changes nothing outside this folder except adding
# the plugin to Claude.
set -e
cd "$(dirname "$0")"
DIR="$(pwd)"

say() { printf '%s\n' "$*"; }
fail() { say "Pass: $*"; exit 1; }

command -v git >/dev/null || fail "git is missing. Install it with: xcode-select --install"
command -v node >/dev/null || fail "Node is missing. Install Node 24 or newer from https://nodejs.org"
MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
[ "$MAJOR" -ge 24 ] || fail "Node $MAJOR is too old. Pass needs Node 24 or newer (https://nodejs.org)."

say "Fetching the network library (about 12 MB)..."
(cd plugin/app && npm ci --omit=dev --no-audit --no-fund --loglevel=error)

if command -v claude >/dev/null; then
  claude plugin marketplace add "$DIR" >/dev/null 2>&1 || claude plugin marketplace update pass >/dev/null 2>&1 || true
  claude plugin install pass@pass
  say ""
  say "Pass is installed. Open a new Claude session and type: /pass name <your name>"
else
  say ""
  say "Almost done. The claude command is not on this Mac, so add the plugin in the app:"
  say "  click + next to the prompt box, then Plugins, Add marketplace, and enter: $DIR"
  say "  then Add plugin, and pick pass."
  say "Then open a new session and type: /pass name <your name>"
fi
