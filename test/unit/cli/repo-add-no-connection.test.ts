import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { depsFor } from "../../helpers/hq-world.ts";
import { tempDir } from "../../helpers/tmp.ts";

function bunRepo() {
  const root = tempDir();
  writeFileSync(join(root, "package.json"), JSON.stringify({ scripts: { test: "bun test" } }));
  writeFileSync(join(root, "bun.lock"), "");
  mkdirSync(join(root, ".git"));
  return root;
}
const homeCfg = (home: string) => join(home, ".devd", "config.json");

async function add(root: string, home: string, project: string) {
  const out: string[] = [];
  const deps = {
    ...depsFor(
      { home, clock: new FakeClock() },
      (t) => out.push(t),
      () => {},
    ),
    cwd: root,
    repoAdd: {
      isTTY: () => false,
      gate: async (_r: string, c: { test_report?: string | undefined }) => {
        mkdirSync(join(root, ".devd"), { recursive: true });
        writeFileSync(join(root, c.test_report ?? ""), "<testsuites/>");
        return { ok: true, detail: "" };
      },
    },
  };
  const mod = await import("../../../src/cli/repo-add.ts");
  const code = await mod.repoCommand(
    ["add", root, "--default-branch", "main", "--overwrite", "--project", project],
    deps,
  );
  return { code, out: out.join("") };
}

describe("devd repo add for a project with no tracker connection", () => {
  for (const [project = "", label = ""] of [
    ["alpha", "first"],
    ["beta", "second"],
  ]) {
    test(`${label} project: says the connection is missing, then the connection makes it active`, async () => {
      const root = bunRepo();
      const home = tempDir();
      const first = await add(root, home, project);
      expect(first.code).toBe(0);
      expect(first.out).toContain("has no tracker connection");
      expect(first.out).toContain("devd init");
      expect(first.out).toContain(root);
      expect(first.out).not.toContain("is active");

      const again = await add(root, home, project);
      expect(again.code).toBe(0);
      expect(again.out).toContain("has no tracker connection");
      expect(again.out).toContain("devd init");
      expect(again.out).toContain(root);
      expect(again.out).not.toContain("already active");

      const cfg = JSON.parse(readFileSync(homeCfg(home), "utf8"));
      cfg.connections = { main: { kind: "file", file: join(home, "t.json") } };
      cfg.projects[project].connection = "main";
      writeFileSync(homeCfg(home), JSON.stringify(cfg));
      const done = await add(root, home, project);
      expect(done.code).toBe(0);
      expect(done.out).toContain("is already active");
      expect(done.out).not.toContain("tracker connection");
    });
  }
});
