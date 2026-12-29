import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { writeMarker } from "../../../src/verify/marker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const CARD = CardId.parse("A-1");

function homeOf(): string {
  const h = tempDir("worker-verify-live-");
  mkdirSync(join(h, ".devd"));
  writeFileSync(
    join(h, ".devd", "config.json"),
    JSON.stringify({ claude_model: "claude-opus-5-5" }),
  );
  return h;
}

async function ask(home: string, card: string) {
  const out: string[] = [];
  const never = (what: string) => () => {
    throw new Error(`never reaches ${what}`);
  };
  const deps: CliDeps = {
    clock: new FakeClock(10_000_000),
    env: { HOME: home },
    cwd: home,
    out: (t) => out.push(t),
    err: () => {},
    which: () => null,
    tracker: never("a tracker"),
    reviewer: never("a reviewer"),
    verifyResults: storedVerifyResults,
    runner: never("a session"),
    git: gitRunner,
    codeHost: never("a code host"),
    readStdin: async () => JSON.stringify({ card }),
    verifyCard: never("a verifier"),
  };
  const code = await main(["worker", "verify-live"], deps);
  return { code, reply: JSON.parse(out.join("") || "{}") };
}

describe("devd worker verify-live", () => {
  test("says no verify runs when the host has no marker and no row", async () => {
    const h = homeOf();
    expect(await ask(h, CARD)).toEqual({ code: 0, reply: { result: "live", running: false } });
  });

  test("says a verify runs when the marker names a live process", async () => {
    const h = homeOf();
    writeMarker(join(h, ".devd", "locks"), CARD, process.pid, 1);
    expect((await ask(h, CARD)).reply).toEqual({ result: "live", running: true });
  });

  test("says a verify runs when an open row holds a live pid, and not for a dead pid", async () => {
    const h = homeOf();
    const opened = Store.open(join(h, ".devd", "devd.db"), new FakeClock(10_000_000));
    if (!opened.ok) throw new Error(opened.error.kind);
    opened.value.admitVerify(CARD, 2_000_000_000);
    opened.value.close();
    expect((await ask(h, CARD)).reply).toEqual({ result: "live", running: false });
    const again = Store.open(join(h, ".devd", "devd.db"), new FakeClock(10_000_000));
    if (!again.ok) throw new Error(again.error.kind);
    again.value.admitVerify(CardId.parse("A-2"), process.pid);
    again.value.close();
    expect((await ask(h, "A-2")).reply).toEqual({ result: "live", running: true });
  });
});
