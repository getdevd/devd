import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config, Connection } from "../../../src/core/config.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import * as cards from "../../../src/trackers/cards.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const states = {
  ready: "Todo",
  in_progress: "In Progress",
  in_review: "In Review",
  done: "Done",
};
const connection = (api_key_env: string): Connection => ({
  kind: "linear",
  workspace: "w",
  team: "A",
  api_key_env,
  states,
});
const single = {
  connections: { one: connection("LINEAR_KEY") },
  projects: { p: { repo: "/r/o/p", connection: "one" } },
} satisfies Config;
const double = {
  connections: { one: connection("LINEAR_KEY"), two: connection("OTHER_KEY") },
  projects: {
    p: { repo: "/r/o/p", connection: "one" },
    q: { repo: "/r/o/q", connection: "two" },
  },
} satisfies Config;

/**
 * `tlConnectionEnv`, or a no-op where it does not exist yet: before the change, a test
 * then fails by assertion, not by a missing export.
 */
const tlEnv: typeof cards.tlConnectionEnv = (...args) =>
  typeof cards.tlConnectionEnv === "function" ? cards.tlConnectionEnv(...args) : args[2];

const FILE = "LINEAR_KEY=abc\nOTHER_SECRET=zzz\nOTHER_KEY=qqq\n";
const read = (text: string) => () => text;
const missing = () => {
  throw new Error("ENOENT");
};

describe("tlConnectionEnv", () => {
  const base = { PATH: "/bin", DEVD_ROLE: "tl" };

  test("a TL gets only the project's key variable from the file", () => {
    const fakes = { one: new FakeTracker([]) };
    const { factory, built } = fakeFactory(fakes);
    const env = tlEnv(single, undefined, base, "/h", read(FILE));
    expect(Object.keys(env).sort()).toEqual(["DEVD_ROLE", "LINEAR_KEY", "PATH"]);
    expect(env.OTHER_SECRET).toBeUndefined();
    expect(cards.openConnection(single, undefined, env, factory).ok).toBe(true);
    expect(built[0]?.apiKey).toBe("abc");
  });

  for (const role of ["engineer", undefined]) {
    test(`role ${role ?? "none"} reads nothing and gets no key`, () => {
      const input = { PATH: "/bin", ...(role === undefined ? {} : { DEVD_ROLE: role }) };
      let reads = 0;
      const env = tlEnv(single, undefined, input, "/h", () => {
        reads++;
        return FILE;
      });
      expect(env).toBe(input);
      expect(reads).toBe(0);
      const { factory } = fakeFactory({});
      const open = cards.openConnection(single, undefined, env, factory);
      expect(open.ok ? "ok" : open.error.kind).toBe("missing-api-key");
    });
  }

  test("the file's key wins over the environment's", () => {
    let reads = 0;
    const { factory, built } = fakeFactory({ one: new FakeTracker([]) });
    const env = tlEnv(single, undefined, { ...base, LINEAR_KEY: "fromenv" }, "/h", () => {
      reads++;
      return FILE;
    });
    expect(reads).toBe(1);
    cards.openConnection(single, undefined, env, factory);
    expect(built[0]?.apiKey).toBe("abc");
  });

  test("an unreadable file, no matching line or an empty value changes nothing", () => {
    for (const reader of [missing, read("OTHER=1\n"), read("LINEAR_KEY=\n"), read("")]) {
      expect(tlEnv(single, undefined, base, "/h", reader)).toBe(base);
    }
  });

  test("parsing", () => {
    const get = (text: string) => tlEnv(single, undefined, base, "/h", read(text)).LINEAR_KEY;
    expect(get("# LINEAR_KEY=no\n\n  \nLINEAR_KEY=yes\n")).toBe("yes");
    expect(get('LINEAR_KEY="q"\n')).toBe("q");
    expect(get("LINEAR_KEY='q'\n")).toBe("q");
    expect(get("LINEAR_KEY=one\nLINEAR_KEY=two\n")).toBe("two");
    expect(get("LINEAR_KEY=a=b==\n")).toBe("a=b==");
    expect(get("LINEAR_KEY_X=no\n")).toBeUndefined();
  });

  test("with two projects only the chosen project's variable is added; none chosen reads nothing", () => {
    expect(tlEnv(double, "q", base, "/h", read(FILE)).LINEAR_KEY).toBeUndefined();
    expect(tlEnv(double, "q", base, "/h", read(FILE)).OTHER_KEY).toBe("qqq");
    expect(tlEnv(double, "p", base, "/h", read(FILE)).OTHER_KEY).toBeUndefined();
    let reads = 0;
    const env = tlEnv(double, undefined, base, "/h", () => {
      reads++;
      return FILE;
    });
    expect(env).toBe(base);
    expect(reads).toBe(0);
  });
});

describe("devd card list as a TL", () => {
  async function run(pollEnv: string | null | "dir", role = "tl") {
    const home = tempDir();
    mkdirSync(join(home, ".devd"));
    writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(single));
    if (pollEnv === "dir") mkdirSync(join(home, ".devd", "poll.env"));
    else if (pollEnv !== null) writeFileSync(join(home, ".devd", "poll.env"), pollEnv);
    const fake = new FakeTracker([
      { id: "s1", name: "Todo" },
      { id: "s2", name: "In Progress" },
      { id: "s3", name: "In Review" },
      { id: "s4", name: "Done" },
    ]);
    fake.put("A-1", "Todo", "first");
    const { factory } = fakeFactory({ one: fake });
    let out = "";
    let err = "";
    const deps: CliDeps = {
      clock: new FakeClock(1_000),
      env: { HOME: home, DEVD_ROLE: role },
      cwd: "/nonexistent",
      out: (t) => {
        out += t;
      },
      err: (t) => {
        err += t;
      },
      which: () => null,
      tracker: factory,
      reviewer: () => {
        throw new Error("no reviewer");
      },
      verifyResults: storedVerifyResults,
      runner: () => {
        throw new Error("no session");
      },
      git: gitRunner,
      codeHost: () => {
        throw new Error("no ship");
      },
      readStdin: async () => "",
    };
    const code = await main(["card", "list", "--ready", "--project", "p"], deps);
    return { code, out, err, home };
  }

  test("the key in poll.env lets the command run", async () => {
    const res = await run("LINEAR_KEY=abc\n");
    expect(res.code).toBe(0);
    expect(res.out).toContain("A-1");
  });

  test("an Engineer with the same file still exits 2 without the file in the message", async () => {
    const res = await run("LINEAR_KEY=abc\n", "engineer");
    expect(res.code).toBe(2);
    expect(res.err).not.toContain("poll.env");
  });

  const cases: [string, string | null][] = [
    ["missing", null],
    ["no matching line", "OTHER_SECRET=topsecret\n"],
    ["empty value", "LINEAR_KEY=\nOTHER_SECRET=topsecret\n"],
    ["unreadable", "dir"],
  ];
  for (const [label, file] of cases) {
    test(`a TL with a file that is ${label} exits 2 and names the variable and file`, async () => {
      const res = await run(file);
      expect(res.code).toBe(2);
      expect(res.err).toContain("LINEAR_KEY");
      expect(res.err).toContain("poll.env");
      expect(res.err).not.toContain("topsecret");
    });
  }
});
