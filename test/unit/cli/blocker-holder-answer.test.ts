/** A blocker is held only by a role that `devd blocker answer` accepts. */

import { describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import * as rank from "../../../src/core/role-rank.ts";
import { Store } from "../../../src/core/store.ts";
import { openBlocker } from "../../../src/tick/blocker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const cos = "00000000-0000-4000-8000-0000000000c1";
const eng = "00000000-0000-4000-8000-0000000000c2";

function world() {
  const dir = tempDir();
  mkdirSync(join(dir, ".devd"));
  const opened = Store.open(join(dir, ".devd", "devd.db"), new FakeClock(1_800_000_000_000));
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  store.operatorOn = true;
  const add = (id: string, role: "em" | "engineer", name: string) =>
    store.insertSession({
      session_id: id,
      name,
      role,
      card_id: null,
      project: null,
      machine: "hq",
      runtime: "claude",
      handle: "h",
      cwd: "/w",
      status: "running",
      started_at: 1,
    });
  add(cos, "em", "cos");
  add(eng, "engineer", "eng");
  let n = 0;
  const open = (holder?: string) =>
    openBlocker(store, {
      card: `A-${++n}`,
      project: "devd",
      cause: `c.${n}`,
      detail: "d",
      remedy: { kind: "none" },
      check: { kind: "holder-answer" },
      ...(holder === undefined ? {} : { holder }),
    }).blocker;
  return { store, open };
}

describe("blocker holder", () => {
  test("a new blocker held by the chief of staff is held by em", () => {
    const w = world();
    expect(w.open(cos).owner).toBe("em");
    expect(w.open("cos").owner).toBe("em");
    expect(w.open(eng).owner).toBe("em");
  });

  test("a blocker moved to the chief of staff is held by em", () => {
    const w = world();
    const b = w.open();
    expect(b.owner).toBe("tl:devd");
    try {
      w.store.moveBlocker(b.id, b.seq, "open", cos, "test");
    } catch {
      // A store that refuses the move leaves the old holder, which the check below reads.
    }
    expect(w.store.getBlocker(b.id)?.owner).toBe("em");
  });

  test("tl, em and owner holders stay", () => {
    const w = world();
    expect(w.open("tl:devd").owner).toBe("tl:devd");
    expect(w.open("em").owner).toBe("em");
    expect(w.open("owner").owner).toBe("owner");
  });

  test("mayAnswerBlocker", () => {
    expect(typeof rank.mayAnswerBlocker).toBe("function");
    expect(rank.mayAnswerBlocker("owner", true)).toBe(true);
    expect(rank.mayAnswerBlocker("operator", true)).toBe(true);
    expect(rank.mayAnswerBlocker("em", false)).toBe(true);
    expect(rank.mayAnswerBlocker("em", true)).toBe(false);
    expect(rank.mayAnswerBlocker("tl", false)).toBe(false);
    expect(rank.mayAnswerBlocker("engineer", false)).toBe(false);
    expect(rank.mayAnswerBlocker(undefined, false)).toBe(false);
  });
});
