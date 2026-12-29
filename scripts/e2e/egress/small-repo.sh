#!/usr/bin/env bash
# Makes a small bun repo whose gate passes in seconds, and runs `devd repo add` on it.
# The egress run uses it for the repo-add step, so the step measures devd's own network use
# and not the test suite of a large fixture. A fresh directory per run: a second run on the
# same user does not meet the first one.
#
# usage: small-repo.sh   (as the test user, with devd and bun on PATH)
set -euo pipefail

mkdir -p "$HOME/work"
dir=$(mktemp -d "$HOME/work/small.XXXXXX")
cd "$dir"
git init --quiet -b main
# One dependency from a local path: bun writes a lockfile (devd repo add needs one) and the
# install needs no registry.
mkdir left
cat >left/package.json <<'JSON'
{ "name": "left", "version": "1.0.0" }
JSON
cat >package.json <<'JSON'
{
  "name": "small",
  "private": true,
  "scripts": { "lint": "true" },
  "dependencies": { "left": "file:./left" }
}
JSON
cat >small.test.ts <<'TS'
import { expect, test } from "bun:test";

test("adds", () => expect(1 + 1).toBe(2));
TS
printf 'node_modules\n.devd\n' >.gitignore
bun install --silent
git add -A
git commit --quiet -m "A small repo for the egress run"
devd repo add "$dir" --default-branch main
