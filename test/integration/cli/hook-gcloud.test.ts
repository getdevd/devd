import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { Store } from "../../../src/core/store.ts";
import { SupervisedClock } from "../../helpers/supervised-clock.ts";
import { tempDir } from "../../helpers/tmp.ts";

// The longest test makes two hook calls in a row, each waiting at most the 30 s describe
// deadline (run() kills a stuck gcloud at it), plus setup and cleanup.
setDefaultTimeout(2 * 30_000 + 10_000);

/** The describe deadline the describer tests use. The fake gcloud exits at once, so it only bounds a stall: at most four calls in a test, 4 s. */
const SHORT_DEADLINE_MS = 1_000;

const DISKS = "https://www.googleapis.com/compute/v1/projects/p/zones/z/disks";
const TWO_DISKS = JSON.stringify({
  name: "vm1",
  disks: [
    { source: `${DISKS}/vm1`, boot: true, autoDelete: true },
    { source: `${DISKS}/d1`, boot: false, autoDelete: false },
  ],
});

/** A temp devd home, a bin directory holding a fake `gcloud`, and the environment that finds both. */
function setup(env: Record<string, string> = {}) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  const bin = tempDir();
  const argsFile = join(bin, "args.txt");
  const stdoutFile = join(bin, "stdout.txt");
  const exitFile = join(bin, "exit.txt");
  const script = [
    "#!/bin/sh",
    `echo "$@" >> '${argsFile}'`,
    `cat '${stdoutFile}'`,
    `[ -f '${join(bin, "stderr.txt")}' ] && cat '${join(bin, "stderr.txt")}' >&2`,
    // hygiene-allow real-deadline: the child hangs until the test or the gate kills it.
    `[ -f '${join(bin, "sleep.txt")}' ] && sleep 30`,
    `exit "$(cat '${exitFile}')"`,
    "",
  ].join("\n");
  writeFileSync(join(bin, "gcloud"), script);
  chmodSync(join(bin, "gcloud"), 0o755);
  writeFileSync(exitFile, "0");
  writeFileSync(stdoutFile, TWO_DISKS);
  const fullEnv: Record<string, string> = {
    HOME: home,
    PATH: `${bin}:/usr/bin:/bin`,
    ...env,
  };
  const deps = (over: Partial<CliDeps> = {}): CliDeps => ({
    clock: new SupervisedClock(5_000),
    env: fullEnv,
    cwd: home,
    out: () => {},
    err: () => {},
    which: () => null,
    tracker: () => {
      throw new Error("a hook never reaches a tracker");
    },
    reviewer: () => {
      throw new Error("a hook never reaches a reviewer");
    },
    verifyResults: () => {
      throw new Error("a hook never reads verify results");
    },
    runner: () => {
      throw new Error("a hook never starts a session");
    },
    codeHost: () => {
      throw new Error("a hook never reaches a code host");
    },
    git: () => {
      throw new Error("a hook never runs git through the runner");
    },
    readStdin: async () => "",
    ...over,
  });
  const put = (name: string, text: string) => writeFileSync(join(bin, name), text);
  const calls = () =>
    existsSync(argsFile)
      ? readFileSync(argsFile, "utf8")
          .split("\n")
          .filter((l) => l !== "")
      : [];
  const dbPath = join(home, ".devd", "devd.db");
  const saveText = (
    card: string,
    connection: string,
    title: string,
    description: string,
    at = 1,
  ) => {
    const store = Store.open(dbPath, new FakeClock(1));
    if (!store.ok) throw new Error("test store did not open");
    store.value.saveCardText({
      card_id: LinearId.parse(card),
      connection,
      title,
      description,
      saved_at: at,
    });
    store.value.close();
  };
  return { home, bin, deps, put, calls, saveText, dbPath, env: fullEnv };
}

/** Loads the module inside a test, so a base without it fails by assertion, not by a load error. */
async function gcloudHelpers() {
  const mod = await import("../../../src/cli/hook-gcloud.ts").catch(() => null);
  expect(mod?.cardTextReader).toBeDefined();
  expect(mod?.instanceDescriber).toBeDefined();
  if (mod === null) throw new Error("src/cli/hook-gcloud.ts is missing");
  return mod;
}

describe("cardTextReader", () => {
  test("returns the saved title and description; the newest row wins", async () => {
    const { cardTextReader } = await gcloudHelpers();
    const s = setup({ DEVD_CARD: "MOX-1" });
    s.saveText("MOX-1", "c1", "T", "D", 10);
    expect(await cardTextReader(s.deps())()).toEqual({ ok: true, text: "# T\n\nD" });
    s.saveText("MOX-1", "c2", "New", "Newer", 20);
    s.saveText("MOX-1", "c3", "Old", "Older", 5);
    expect(await cardTextReader(s.deps())()).toEqual({ ok: true, text: "# New\n\nNewer" });
  });

  test("fails with the exact text when the card, the row or the store is missing", async () => {
    const { cardTextReader } = await gcloudHelpers();
    const none = setup();
    expect(await cardTextReader(none.deps())()).toEqual({
      ok: false,
      error: "the session has no card",
    });
    const s = setup({ DEVD_CARD: "MOX-1" });
    s.saveText("MOX-2", "c1", "T", "D");
    expect(await cardTextReader(s.deps())()).toEqual({
      ok: false,
      error: "no saved text for card MOX-1",
    });
    const bad = setup({ DEVD_CARD: "MOX-1" });
    mkdirSync(join(bad.home, "a-directory"));
    writeFileSync(
      join(bad.home, ".devd", "config.json"),
      JSON.stringify({ db_path: join(bad.home, "a-directory"), projects: {} }),
    );
    const res = await cardTextReader(bad.deps())();
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toStartWith("cannot open the devd store: ");
  });
});

describe("instanceDescriber", () => {
  const describer = async (s: ReturnType<typeof setup>) => {
    const { instanceDescriber } = await gcloudHelpers();
    return instanceDescriber(s.deps(), new MemoryLogger(new FakeClock(1)), SHORT_DEADLINE_MS);
  };

  test("returns the disks, named by the last segment of their source", async () => {
    const s = setup();
    expect(await (await describer(s))("vm1", {})).toEqual({
      ok: true,
      disks: [
        { name: "vm1", boot: true, autoDelete: true },
        { name: "d1", boot: false, autoDelete: false },
      ],
    });
  });

  test("a disk without boot or autoDelete counts as false; no disks gives an empty list", async () => {
    const s = setup();
    s.put("stdout.txt", JSON.stringify({ disks: [{ source: `${DISKS}/x1`, extra: 1 }] }));
    expect(await (await describer(s))("vm1", {})).toEqual({
      ok: true,
      disks: [{ name: "x1", boot: false, autoDelete: false }],
    });
    s.put("stdout.txt", JSON.stringify({ disks: [] }));
    expect(await (await describer(s))("vm1", {})).toEqual({ ok: true, disks: [] });
  });

  test("passes only the scope flags that are set, each once", async () => {
    const s = setup();
    await (await describer(s))("vm1", { zone: "z" });
    await (await describer(s))("vm1", {
      project: "p",
      zone: "z",
      account: "a@b.c",
      configuration: "cfg",
    });
    await (await describer(s))("vm1", {});
    expect(s.calls()).toEqual([
      "compute instances describe vm1 --format=json --zone=z",
      "compute instances describe vm1 --format=json --project=p --zone=z --account=a@b.c --configuration=cfg",
      "compute instances describe vm1 --format=json",
    ]);
  });

  test("a failed, unreadable or timed-out describe is an error", async () => {
    const s = setup();
    s.put("exit.txt", "1");
    s.put("stdout.txt", "");
    s.put("stderr.txt", "boom\nsecond line\n");
    expect(await (await describer(s))("vm1", {})).toEqual({
      ok: false,
      error: "gcloud describe failed: boom",
    });
    s.put("exit.txt", "0");
    s.put("stdout.txt", "not json");
    expect(await (await describer(s))("vm1", {})).toEqual({
      ok: false,
      error: "gcloud describe returned unreadable output",
    });
    s.put("stdout.txt", "{}");
    expect(await (await describer(s))("vm1", {})).toEqual({
      ok: false,
      error: "gcloud describe returned unreadable output",
    });
    s.put("sleep.txt", "");
    s.put("stdout.txt", TWO_DISKS);
    // A supervised clock also arms run()'s timer on real time, so the sleeping fake is killed.
    const { instanceDescriber } = await gcloudHelpers();
    const slow = await instanceDescriber(
      s.deps(),
      new MemoryLogger(new FakeClock(1)),
      300,
    )("vm1", {});
    expect(slow.ok).toBe(false);
  });
});

describe("devd hook pre-bash with a gcloud delete", () => {
  const LISTED = "## Delete targets\n- gce-instance vm1\n- gce-disk vm1\n";

  async function hook(s: ReturnType<typeof setup>, command: string) {
    let err = "";
    const code = await main(["hook", "pre-bash"], {
      ...s.deps({
        err: (t) => {
          err += t;
        },
        readStdin: async () =>
          JSON.stringify({
            session_id: "x",
            cwd: s.home,
            hook_event_name: "PreToolUse",
            tool_name: "Bash",
            tool_input: { command },
          }),
      }),
    });
    return { code, err };
  }

  const engineer = {
    DEVD_SESSION_SECRET: "test-secret",
    DEVD_SESSION_ID: "sess",
    DEVD_ROLE: "engineer",
    DEVD_CARD: "MOX-1",
  };
  const vm1Boot = JSON.stringify({
    disks: [{ source: `${DISKS}/vm1`, boot: true, autoDelete: true }],
  });

  test("allows a delete the card lists and denies one it does not", async () => {
    const s = setup(engineer);
    s.saveText("MOX-1", "c1", "T", LISTED);
    s.put("stdout.txt", vm1Boot);
    const ok = await hook(s, "gcloud compute instances delete vm1 --zone z");
    expect(ok).toEqual({ code: 0, err: "" });
    const other = await hook(s, "gcloud compute instances delete vm2 --zone z");
    expect(other.code).toBe(2);
    expect(other.err).toContain("gce-instance vm2");
  });

  test("denies a delete that would also remove an auto-delete disk the card does not list", async () => {
    const s = setup(engineer);
    s.saveText("MOX-1", "c1", "T", LISTED);
    s.put(
      "stdout.txt",
      JSON.stringify({
        disks: [
          { source: `${DISKS}/vm1`, boot: true, autoDelete: true },
          { source: `${DISKS}/d1`, boot: false, autoDelete: true },
        ],
      }),
    );
    const res = await hook(s, "gcloud compute instances delete vm1 --zone z");
    expect(res.code).toBe(2);
    expect(res.err).toContain("gce-disk d1");
  });

  test("denies a delete in a session with no card, and does not run gcloud for a list", async () => {
    const tl = setup({
      DEVD_SESSION_SECRET: "test-secret",
      DEVD_SESSION_ID: "sess",
      DEVD_ROLE: "tl",
    });
    expect((await hook(tl, "gcloud compute instances delete vm1 --zone z")).code).toBe(2);
    expect(tl.calls()).toEqual([]);
    const s = setup(engineer);
    s.saveText("MOX-1", "c1", "T", LISTED);
    expect(await hook(s, "gcloud compute instances list")).toEqual({ code: 0, err: "" });
    expect(s.calls()).toEqual([]);
  });
});
