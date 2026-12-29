/** scripts/owner-scan.sh and the root LICENSE copyright line. Placeholders only. */
import { describe, expect, test } from "bun:test";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { exec } from "../../helpers/cli.ts";
import { childEnv } from "../../helpers/env.ts";
import { tempDir } from "../../helpers/tmp.ts";

const SCRIPT = resolve(import.meta.dir, "../../../scripts/owner-scan.sh");
const COPY = "Copyright (c) 2026 example-name";

async function sh(cwd: string, cmd: string, args: string[], env: Record<string, string> = {}) {
  return exec({
    cmd,
    args,
    purpose: "build a fixture tree and run the owner scanner",
    // hygiene-allow real-deadline: kill limit for a child that ends at once; it does not decide the result.
    timeoutMs: 5_000,
    cwd,
    env: childEnv(cwd, env),
  });
}

async function scan(files: Record<string, string>, paths: string[]) {
  const dir = tempDir("owner-scan-licence");
  await sh(dir, "git", ["init", "-q"]);
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(dir, name, ".."), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  const rules = join(tempDir("owner-scan-licence-rules"), "rules");
  writeFileSync(rules, "example-name\n");
  const r = await sh(dir, "bash", [SCRIPT, ...paths], { OWNER_SCAN_RULES: rules });
  return { code: r.exitCode, out: r.stdout };
}

const licence = (line3: string, extra = "") => `MIT License\n\n${line3}\n${extra}`;

describe("owner-scan LICENSE", () => {
  test("the copyright line 3 of the root LICENSE gets no hit", async () => {
    const r = await scan({ LICENSE: licence(COPY) }, ["LICENSE"]);
    expect(r.out).toBe("");
    expect(r.code).toBe(0);
  });

  test("another line of the root LICENSE is a hit", async () => {
    const r = await scan({ LICENSE: licence(COPY, "example-name\n") }, ["LICENSE"]);
    expect(r.out).toBe("LICENSE:4: example-name\n");
    expect(r.code).toBe(1);
  });

  test("a copyright line that is not line 3 is a hit", async () => {
    const r = await scan({ LICENSE: `MIT License\n\nx\n${COPY}\n` }, ["LICENSE"]);
    expect(r.out).toBe("LICENSE:4: example-name\n");
    expect(r.code).toBe(1);
  });

  test("line 3 without the copyright prefix is a hit", async () => {
    const r = await scan({ LICENSE: licence("by example-name") }, ["LICENSE"]);
    expect(r.out).toBe("LICENSE:3: example-name\n");
    expect(r.code).toBe(1);
  });

  test("docs/LICENSE with the copyright line is a hit", async () => {
    const r = await scan({ "docs/LICENSE": licence(COPY) }, ["docs/LICENSE"]);
    expect(r.out).toBe("docs/LICENSE:3: example-name\n");
    expect(r.code).toBe(1);
  });
});

describe("owner-scan LICENSE by location", () => {
  test("./LICENSE at the root gets no hit", async () => {
    const r = await scan({ LICENSE: licence(COPY) }, ["./LICENSE"]);
    expect(r.out).toBe("");
    expect(r.code).toBe(0);
  });

  test("scanning from docs, LICENSE is docs/LICENSE and is a hit", async () => {
    const dir = tempDir("owner-scan-licence-cwd");
    await sh(dir, "git", ["init", "-q"]);
    mkdirSync(join(dir, "docs"));
    writeFileSync(join(dir, "docs", "LICENSE"), licence(COPY));
    const rules = join(tempDir("owner-scan-licence-rules"), "rules");
    writeFileSync(rules, "example-name\n");
    const r = await sh(join(dir, "docs"), "bash", [SCRIPT, "LICENSE"], { OWNER_SCAN_RULES: rules });
    expect(r.stdout).toBe("LICENSE:3: example-name\n");
    expect(r.exitCode).toBe(1);
  });
});

describe("owner-scan LICENSE symlink", () => {
  test("docs/LICENSE linked to the root LICENSE is a hit", async () => {
    const dir = tempDir("owner-scan-licence-link");
    await sh(dir, "git", ["init", "-q"]);
    writeFileSync(join(dir, "LICENSE"), licence(COPY));
    mkdirSync(join(dir, "docs"));
    symlinkSync("../LICENSE", join(dir, "docs", "LICENSE"));
    const rules = join(tempDir("owner-scan-licence-rules"), "rules");
    writeFileSync(rules, "example-name\n");
    const r = await sh(dir, "bash", [SCRIPT, "docs/LICENSE"], { OWNER_SCAN_RULES: rules });
    expect(r.stdout).toBe("docs/LICENSE:3: example-name\n");
    expect(r.exitCode).toBe(1);
  });
});
