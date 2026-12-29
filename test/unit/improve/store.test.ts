import { beforeEach, describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { tempDir } from "../../helpers/tmp.ts";

let home: string;
let clock: FakeClock;
let proposals: string;

beforeEach(() => {
  home = tempDir("improve-");
  clock = new FakeClock(1_000);
  proposals = join(home, ".devd", "proposals");
});

async function devd(...argv: string[]) {
  let out = "";
  let err = "";
  const deps: CliDeps = {
    clock,
    env: { HOME: home },
    cwd: home,
    out: (t) => {
      out += t;
    },
    err: (t) => {
      err += t;
    },
    which: () => null,
    tracker: () => {
      throw new Error("no tracker");
    },
    reviewer: () => {
      throw new Error("no reviewer");
    },
    verifyResults: storedVerifyResults,
    runner: () => {
      throw new Error("no session");
    },
    git: () => {
      throw new Error("no git");
    },
    codeHost: () => {
      throw new Error("no ship");
    },
    readStdin: async () => "",
  };
  const code = await main(["improve", ...argv], deps);
  return { code, out, err };
}

const ADD = ["add", "--title", "T", "--goal", "G", "--criterion", "C1", "--criterion", "C2"];
const fileOf = (id: string) => join(proposals, `${id}.json`);
/** The stored proposal; a missing file fails by assertion. */
function read(id: string) {
  expect(existsSync(fileOf(id))).toBe(true);
  return JSON.parse(readFileSync(fileOf(id), "utf8"));
}
const files = () => (existsSync(proposals) ? readdirSync(proposals) : []);

describe("devd improve", () => {
  test("add writes P-1 with numbered criteria", async () => {
    const r = await devd(...ADD, "--changes-setting");
    expect(r.code).toBe(0);
    expect(r.out).toBe("P-1\n");
    expect(read("P-1")).toMatchObject({
      title: "T",
      goal: "G",
      changesSetting: true,
      criteria: [
        { n: 1, text: "C1" },
        { n: 2, text: "C2" },
      ],
    });
    expect((await devd(...ADD)).out).toBe("P-2\n");
    expect(read("P-2").changesSetting).toBe(false);
  });

  test("two adds at once get two ids and two files", async () => {
    const [a, b] = await Promise.all([devd(...ADD), devd(...ADD)]);
    expect([a.out, b.out].sort()).toEqual(["P-1\n", "P-2\n"]);
    expect(
      files()
        .filter((f) => f.endsWith(".json"))
        .sort(),
    ).toEqual(["P-1.json", "P-2.json"]);
  });

  test("a second approval keeps the first", async () => {
    await devd(...ADD);
    expect((await devd("approve", "P-1", "--by", "alice")).code).toBe(0);
    expect(read("P-1").approval).toEqual({ by: "alice", at: 1_000 });
    clock.advance(5_000);
    expect((await devd("approve", "P-1", "--by", "bob")).code).toBe(0);
    expect(read("P-1").approval).toEqual({ by: "alice", at: 1_000 });
  });

  test("attach-report stores an existing file and refuses a missing one", async () => {
    await devd(...ADD);
    const report = join(home, "report.md");
    writeFileSync(report, "r");
    expect((await devd("attach-report", "P-1", report)).code).toBe(0);
    expect(read("P-1").replayReport).toBe(report);
    const before = readFileSync(fileOf("P-1"), "utf8");
    const bad = await devd("attach-report", "P-1", join(home, "none.md"));
    expect(bad.code).not.toBe(0);
    expect(readFileSync(fileOf("P-1"), "utf8")).toBe(before);
  });

  test.each([
    ["approve then attach", true],
    ["attach then approve", false],
  ])("%s keeps every field", async (_name, approveFirst) => {
    await devd(...ADD, "--changes-setting");
    const report = join(home, "report.md");
    writeFileSync(report, "r");
    const approve = () => devd("approve", "P-1", "--by", "alice");
    const attach = () => devd("attach-report", "P-1", report);
    if (approveFirst) {
      await approve();
      await attach();
    } else {
      await attach();
      await approve();
    }
    expect(read("P-1")).toEqual({
      id: "P-1",
      title: "T",
      goal: "G",
      changesSetting: true,
      criteria: [
        { n: 1, text: "C1" },
        { n: 2, text: "C2" },
      ],
      approval: { by: "alice", at: 1_000 },
      replayReport: report,
    });
  });

  test("show --json prints all fields", async () => {
    await devd(...ADD, "--changes-setting");
    await devd("approve", "P-1", "--by", "alice");
    const report = join(home, "report.md");
    writeFileSync(report, "r");
    await devd("attach-report", "P-1", report);
    const r = await devd("show", "P-1", "--json");
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out)).toEqual({
      id: "P-1",
      title: "T",
      goal: "G",
      changesSetting: true,
      criteria: [
        { n: 1, text: "C1" },
        { n: 2, text: "C2" },
      ],
      approval: { by: "alice", at: 1_000 },
      replayReport: report,
    });
  });

  test("an unknown id is refused and makes no file", async () => {
    const report = join(home, "report.md");
    writeFileSync(report, "r");
    for (const argv of [
      ["show", "P-9"],
      ["approve", "P-9", "--by", "a"],
      ["attach-report", "P-9", report],
    ]) {
      expect((await devd(...argv)).code).not.toBe(0);
    }
    expect(files()).toEqual([]);
  });

  test("a proposal with no criterion is refused and makes no file", async () => {
    const r = await devd("add", "--title", "T", "--goal", "G");
    expect(r.code).not.toBe(0);
    expect(files()).toEqual([]);
  });
});
