import { afterEach, describe, expect, test } from "bun:test";
import { hqCallFor, hqStore } from "../../../src/cli/hq-call.ts";
import { HQ_OPS } from "../../../src/cli/hq-ops.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId } from "../../../src/core/ids.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { depsFor, HQ_SSH, HqWorld, homeWith, SESSION_ENV, SID } from "../../helpers/hq-world.ts";
import { removeTempDirs } from "../../helpers/tmp.ts";

afterEach(removeTempDirs);
const BASE = "b".repeat(40);
const TREE = "c".repeat(40);

const row = (over: Record<string, unknown> = {}, result: Record<string, unknown> = {}) => ({
  card_id: "MOX-1",
  base_commit: BASE,
  tree_id: TREE,
  passed: true,
  verified_at: 5,
  result: { card_id: "MOX-1", base_commit: BASE, tree_id: TREE, passed: true, ...result },
  ...over,
});

function setup(env: Record<string, string>) {
  const clock = new FakeClock(1000);
  const world = new HqWorld(clock, HQ_OPS);
  world.store((s) =>
    s.upsertCard({
      card_id: CardId.parse("MOX-1"),
      repo: "/r/fixture",
      card_class: null,
      spawn_time: 1,
      merge_time: null,
      wall_time_ms: null,
      input_tokens: 0,
      cache_read_tokens: 0,
      cache_creation_tokens: 0,
      output_tokens: 0,
    }),
  );
  const call = hqCallFor(
    depsFor(
      { home: homeWith({ hq: HQ_SSH }), clock, env, transport: world },
      () => {},
      () => {},
    ),
  );
  if (call === null) throw new Error("fixture configuration rejected");
  return { world, clock, call };
}

const send = (s: ReturnType<typeof setup>, r: unknown, stage = "full") =>
  hqStore(s.call, s.clock, HQ_OPS, "recordVerification", { row: r, stage, repo_key: "" });
const stored = (s: ReturnType<typeof setup>, stage: "static" | "full") =>
  s.world.store((st) => st.getVerification(CardId.parse("MOX-1"), BASE, TREE, stage, ""));

describe("HQ op recordVerification", () => {
  test("a bare shell stores the row of its own tree and base", async () => {
    const s = setup({});
    expect((await send(s, row(), "static")).ok).toBe(true);
    expect((await send(s, row(), "full")).ok).toBe(true);
    expect(stored(s, "static")?.passed).toBe(true);
    expect(stored(s, "full")?.passed).toBe(true);
  });

  test("a row that differs from its own result is refused", async () => {
    const s = setup({});
    const res = await send(s, row({}, { tree_id: "d".repeat(40) }));
    expect(res.ok).toBe(false);
    expect(stored(s, "full")).toBeNull();
  });

  test("the op is idempotent", () => {
    expect(HQ_OPS.recordVerification?.idempotent).toBe(true);
  });
});

describe("a detached full verify of a session that was stopped", () => {
  const gone = () => {
    const s = setup(SESSION_ENV);
    s.world.store((st) => {
      st.setSessionSecretHash(SID, hashSessionSecret(SESSION_ENV.DEVD_SESSION_SECRET));
      st.recordSessionExit(SID, "stop");
    });
    return s;
  };
  const event = (s: ReturnType<typeof setup>, kind: string) =>
    hqStore(s.call, s.clock, HQ_OPS, "appendEvent", { kind, data: { card: "MOX-1" } });

  test("HQ stores its verify.attempt event and its row", async () => {
    const s = gone();
    expect((await event(s, "verify.attempt")).ok).toBe(true);
    expect((await send(s, row())).ok).toBe(true);
    expect(stored(s, "full")?.passed).toBe(true);
  });

  test("the same session is refused an event of another kind and another op", async () => {
    const s = gone();
    expect((await event(s, "command.ok")).ok).toBe(false);
    expect((await hqStore(s.call, s.clock, HQ_OPS, "ping", {})).ok).toBe(false);
  });
});
