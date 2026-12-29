import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { err, ok } from "../../../src/core/result.ts";
import { type SessionUsage, Store } from "../../../src/core/store.ts";
import { type LifecycleDeps, refreshSessions } from "../../../src/sessions/lifecycle.ts";
import type { SessionError, SessionRunner } from "../../../src/sessions/runner.ts";
import { bucketTable } from "../../helpers/bucket-table.ts";
import { tempDir } from "../../helpers/tmp.ts";

const SID = "00000000-0000-4000-8000-0000000000b1";
const USAGE: SessionUsage = {
  input_tokens: 1,
  cache_read_tokens: 2,
  cache_creation_tokens: 3,
  output_tokens: 4,
};
const TABLE = bucketTable((_n, i) => ({
  turns: i + 1,
  input_tokens: 10 * (i + 1),
  cache_read_tokens: 100 * (i + 1),
  cache_creation_tokens: 1000 * (i + 1),
  output_tokens: 10_000 * (i + 1),
}));

const unexpected = async (): Promise<never> => {
  throw new Error("not scripted");
};

const usageError = (): SessionError => ({ kind: "usage-failed", detail: "usage unreadable" });
const bucketsError = (): SessionError => ({ kind: "usage-failed", detail: "buckets unreadable" });

type Answer<T> = { readonly ok: true; readonly value: T | null } | { readonly ok: false };

/** A runner whose session is stopped, with scripted `usage` and `buckets` that log their order. */
function setup(
  usage: Answer<SessionUsage>,
  buckets: Answer<typeof TABLE>,
  status: "running" | "stopped" = "stopped",
) {
  const clock = new FakeClock(1_000_000);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  expect(typeof store.cardBuckets).toBe("function");
  const order: string[] = [];
  const runner: SessionRunner = {
    start: unexpected,
    stop: unexpected,
    resume: unexpected,
    status: async () => ok(status),
    usage: async () => {
      order.push("usage");
      return usage.ok ? ok(usage.value) : err(usageError());
    },
    buckets: async () => {
      order.push("buckets");
      return buckets.ok ? ok(buckets.value) : err(bucketsError());
    },
    idle: unexpected,
    pane: unexpected,
    sendKeys: unexpected,
    activity: unexpected,
    machineSessions: unexpected,
    outsideWork: unexpected,
    detach: unexpected,
    once: unexpected,
  };
  const deps: LifecycleDeps = {
    store,
    runner,
    machines: { hq: { slots: 4 } },
    clock,
    lockDir: join(tempDir(), "locks"),
    rolesDir: tempDir(),
    recoverSessions: false,
  };
  store.insertSession({
    session_id: SID,
    name: "eng:A-1",
    role: "engineer",
    card_id: "A-1",
    project: "p1",
    machine: "hq",
    runtime: "claude",
    handle: "h",
    cwd: "/w",
    status: "running",
    started_at: clock.now() - 1000,
  });
  const refresh = async () => {
    const res = await refreshSessions(deps);
    if (!res.ok) throw new Error(res.error.kind);
    return res.value.warnings;
  };
  return { store, order, refresh };
}

describe("measure reads usage, then token buckets", () => {
  test("both answers are stored", async () => {
    const t = setup({ ok: true, value: USAGE }, { ok: true, value: TABLE });
    expect(await t.refresh()).toEqual([]);
    const row = t.store.getSession(SID);
    expect(row?.output_tokens).toBe(4);
    expect(row?.final_usage_at).not.toBeNull();
    expect(t.store.cardBuckets("A-1")).toEqual(TABLE);
    expect(t.order).toEqual(["usage", "buckets"]);
  });

  test("a bucket error keeps the usage, sets final_usage_at and warns once", async () => {
    const t = setup({ ok: true, value: USAGE }, { ok: false });
    const warnings = await t.refresh();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("eng:A-1");
    expect(warnings[0]).toContain("buckets unreadable");
    const row = t.store.getSession(SID);
    expect(row?.input_tokens).toBe(1);
    expect(row?.output_tokens).toBe(4);
    expect(row?.final_usage_at).not.toBeNull();
    expect(t.store.cardBuckets("A-1")).toBeNull();
  });

  test("a null bucket answer stores no rows", async () => {
    const t = setup({ ok: true, value: USAGE }, { ok: true, value: null });
    expect(await t.refresh()).toEqual([]);
    expect(t.store.cardBuckets("A-1")).toBeNull();
    expect(t.store.getSession(SID)?.final_usage_at).not.toBeNull();
  });

  test("a usage error still reads buckets, stores them and returns the usage warning", async () => {
    const t = setup({ ok: false }, { ok: true, value: TABLE }, "running");
    const warnings = await t.refresh();
    expect(t.order).toEqual(["usage", "buckets"]);
    expect(t.store.cardBuckets("A-1")).toEqual(TABLE);
    const row = t.store.getSession(SID);
    expect(row?.input_tokens).toBeNull();
    expect(row?.output_tokens).toBeNull();
    expect(row?.final_usage_at).toBeNull();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("usage unreadable");
    expect(warnings[0]).not.toContain("buckets unreadable");
  });

  test("both failing: both are called, nothing is stored, the usage warning is returned", async () => {
    const t = setup({ ok: false }, { ok: false }, "running");
    const warnings = await t.refresh();
    expect(t.order).toEqual(["usage", "buckets"]);
    expect(t.store.cardBuckets("A-1")).toBeNull();
    expect(t.store.getSession(SID)?.input_tokens).toBeNull();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("usage unreadable");
  });
});
