/**
 * scripts/release-stable.sh against a stateful `gh` stub in a temp dir. Nothing reaches GitHub.
 * The stub keeps one file per release tag, with its pre-release and latest flags, and logs every call.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { exec, REPO_ROOT } from "../../helpers/cli.ts";
import { childEnv, withPath } from "../../helpers/env.ts";
import { tempDir } from "../../helpers/tmp.ts";

/** The longest one run of release-stable.sh may take. */
const STEP_MS = 30_000;

function fixture(releases: Record<string, string>) {
  const root = tempDir();
  const stubs = join(root, "stubs");
  const state = join(root, "state");
  const home = join(root, "home");
  const calls = join(root, "calls.log");
  for (const d of [stubs, state, home]) mkdirSync(d);
  for (const [tag, flags] of Object.entries(releases)) writeFileSync(join(state, tag), flags);
  writeFileSync(
    join(stubs, "gh"),
    `#!/bin/sh
echo "gh $*" >> "${calls}"
case "$2" in
  view)
    if [ "$3" = --json ]; then
      for f in "${state}"/*; do
        [ -e "$f" ] || continue
        case "$(cat "$f")" in *latest*) basename "$f"; exit 0 ;; esac
      done
      echo "release not found" >&2
      exit 1
    fi
    [ -e "${state}/$3" ]; exit $? ;;
  edit) echo "stable latest" > "${state}/$3"; exit 0 ;;
esac
exit 2
`,
    { mode: 0o755 },
  );
  return {
    run: (version: string) =>
      exec({
        cmd: "bash",
        args: [join(REPO_ROOT, "scripts", "release-stable.sh"), version],
        purpose: "test: release-stable.sh",
        timeoutMs: STEP_MS,
        cwd: root,
        env: childEnv(home, { PATH: withPath(stubs) }),
      }),
    calls: () => (existsSync(calls) ? readFileSync(calls, "utf8").split("\n").filter(Boolean) : []),
  };
}

const edits = (calls: string[]) => calls.filter((c) => c.startsWith("gh release edit"));

describe("scripts/release-stable.sh", () => {
  test("marks the named release stable and latest with one release edit", async () => {
    const f = fixture({ "v1.2.3": "pre" });
    const res = await f.run("1.2.3");
    expect(res.exitCode).toBe(0);
    expect(edits(f.calls())).toEqual(["gh release edit v1.2.3 --prerelease=false --latest"]);
  });

  test("a version with no release exits non-zero and edits nothing", async () => {
    const f = fixture({ "v1.2.4": "pre" });
    const res = await f.run("1.2.3");
    expect(res.exitCode).not.toBe(0);
    expect(edits(f.calls())).toEqual([]);
  });

  test("a version lower than the current stable release exits non-zero and edits nothing", async () => {
    const f = fixture({ "v1.2.3": "pre", "v1.2.4": "stable latest" });
    const res = await f.run("1.2.3");
    expect(res.exitCode).not.toBe(0);
    expect(edits(f.calls())).toEqual([]);
  });

  test("a version higher than the current stable release is marked", async () => {
    const f = fixture({ "v1.2.3": "stable latest", "v1.2.10": "pre" });
    expect((await f.run("1.2.10")).exitCode).toBe(0);
    expect(edits(f.calls()).length).toBe(1);
  });

  test("a stable release outside the first 1000 releases still blocks a lower version", async () => {
    const releases: Record<string, string> = { "v1.2.3": "pre", "v9.0.0": "stable latest" };
    for (let i = 0; i < 1100; i++) releases[`v2.0.${i}`] = "pre";
    const f = fixture(releases);
    expect((await f.run("1.2.3")).exitCode).not.toBe(0);
    expect(edits(f.calls())).toEqual([]);
  });
});
