/** `devd stop <tl> --retire --reason r` retires a TL with the actor devd; it holds no project. */
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { projectStopHolds } from "../../../src/sessions/lifecycle.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { fakeProbe, TEST_VERSION } from "../../helpers/preflight.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const START = 1_800_000_000_000;
const SESSIONS: {
  name: string;
  id: string;
  role: "tl" | "engineer" | "em";
  card: string | null;
}[] = [
  { name: "tl:p", id: "00000000-0000-4000-8000-0000000000b1", role: "tl", card: null },
  { name: "eng:A-1", id: "00000000-0000-4000-8000-0000000000b2", role: "engineer", card: "A-1" },
  { name: "em:p", id: "00000000-0000-4000-8000-0000000000b3", role: "em", card: null },
];
const idOf = (name: string): string => SESSIONS.find((x) => x.name === name)?.id ?? "";

function world() {
  const home = tempDir();
  mkdirSync(join(home, ".devd"), { recursive: true });
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({ claude_model: "claude-opus-5-5" }),
  );
  const runner = new StubRunner();
  const path = join(home, ".devd", "devd.db");
  const store = <T>(f: (s: Store) => T): T => {
    const opened = Store.open(path, new FakeClock(START));
    if (!opened.ok) throw new Error(opened.error.kind);
    try {
      return f(opened.value);
    } finally {
      opened.value.close();
    }
  };
  store((s) => {
    for (const x of SESSIONS) {
      runner.status_.set(x.id, "running");
      s.insertSession({
        session_id: x.id,
        name: x.name,
        role: x.role,
        card_id: x.card,
        project: "p",
        machine: "hq",
        runtime: "fake",
        handle: x.id,
        cwd: "/w",
        status: "running",
        started_at: START,
      });
    }
  });
  const stop = async (args: string[]) => {
    const deps: CliDeps = {
      clock: new FakeClock(START),
      env: { HOME: home },
      cwd: home,
      out: () => {},
      err: () => {},
      which: () => null,
      probe: fakeProbe(),
      version: TEST_VERSION,
      tracker: () => {
        throw new Error("no tracker");
      },
      verifyCard: async () => {
        throw new Error("no verify");
      },
      reviewer: () => {
        throw new Error("no reviewer");
      },
      verifyResults: () => {
        throw new Error("no results");
      },
      runner: () => runner,
      git: gitRunner,
      codeHost: () => {
        throw new Error("no ship");
      },
      readStdin: async () => "{}",
    };
    return await main(["stop", ...args], deps);
  };
  const row = (name: string) => store((s) => s.getSession(idOf(name)));
  const holds = () =>
    store((s) => {
      const eng = s.getSession(idOf("eng:A-1"));
      return eng !== null && projectStopHolds(eng, s);
    });
  return { stop, row, holds };
}

describe("devd stop --retire", () => {
  test("a live TL ends gone with reason stop and actor devd, and holds nothing", async () => {
    const w = world();
    expect(await w.stop(["tl:p", "--retire", "--reason", "r"])).toBe(0);
    expect(w.row("tl:p")?.status).toBe("gone");
    expect(w.row("tl:p")?.exit_reason).toBe("stop");
    expect(w.row("tl:p")?.stop_actor).toBe("devd");
    expect(w.holds()).toBe(false);
  });

  test("without --reason it is refused and changes nothing", async () => {
    const w = world();
    expect(await w.stop(["tl:p", "--retire"])).not.toBe(0);
    expect(w.row("tl:p")?.status).toBe("running");
  });

  test("an Engineer or EM session is refused and changes nothing", async () => {
    const w = world();
    for (const name of ["eng:A-1", "em:p"]) {
      expect(await w.stop([name, "--retire", "--reason", "r"])).not.toBe(0);
      expect(w.row(name)?.status).toBe("running");
    }
  });

  test("a stop without the flag records the caller, and that TL holds the project", async () => {
    const w = world();
    expect(await w.stop(["tl:p"])).toBe(0);
    expect(w.row("tl:p")?.stop_actor).toBe("owner");
    expect(w.holds()).toBe(true);
  });
});
