import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { MAX_PUSH_TEXT, type NewSession, Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { prepareStagingDelivery } from "../../../src/messages/staging.ts";
import { stagingIncident } from "../../../src/pmv/staging-failure.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const card = CardId.parse("X-1");
const commit = "a".repeat(40);
const secret = "test-secret";
const attempt = {
  environment: "stage",
  request: "req-77",
  step: "style-check",
  revision: commit,
  nextCheck: "read the log",
};
const usage = { input_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 0 };
const plain = "SUMMARY X-1: the style check fails on two posts, I rebuild the window";

function fixture() {
  const home = tempDir();
  const devd = join(home, ".devd");
  mkdirSync(devd);
  writeFileSync(
    join(devd, "config.json"),
    JSON.stringify({
      claude_model: "m",
      machines: { hq: { slots: 5 } },
      projects: { p: { repo: home } },
    }),
  );
  const clock = new FakeClock(5_000);
  const opened = Store.open(join(devd, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  store.appendEvent("card.landed", { card, connection: "p", seq: 1, commit, repos: [] });
  const sessions: Pick<NewSession, "session_id" | "name" | "role" | "card_id" | "project">[] = [
    { session_id: "em", name: "em", role: "em", card_id: null, project: null },
    { session_id: "tl", name: "tl:p", role: "tl", card_id: null, project: "p" },
    { session_id: "eng", name: "eng:X-1", role: "engineer", card_id: card, project: "p" },
  ];
  for (const s of sessions)
    store.insertSession({
      ...s,
      machine: "hq",
      runtime: "fake",
      handle: s.session_id,
      cwd: home,
      status: "running",
      started_at: 1,
      secret_hash: hashSessionSecret(secret),
    });
  const incident = () =>
    store.appendEvent("staging.failure", { card, project: "p", landing: 1, attempt });
  const unavailable = (): never => {
    throw new Error("unexpected dependency");
  };
  async function run(id: string, ...argv: string[]) {
    let out = "";
    let err = "";
    const deps: CliDeps = {
      env: { HOME: home, DEVD_SESSION_ID: id, DEVD_SESSION_SECRET: secret, PATH: "/usr/bin:/bin" },
      cwd: home,
      clock,
      out: (v) => {
        out += v;
      },
      err: (v) => {
        err += v;
      },
      which: () => null,
      tracker: fakeFactory({}).factory,
      reviewer: unavailable,
      runner: unavailable,
      codeHost: unavailable,
      git: unavailable,
      verifyResults: storedVerifyResults,
      readStdin: async () => "",
    };
    return { code: await main(argv, deps), out, err };
  }
  const tellOwner = (...argv: string[]) =>
    run("em", "tell", "owner", "--kind", "owner-finding", ...argv);
  const tellLead = (...argv: string[]) =>
    run("em", "tell", "lead", "--kind", "owner-finding", ...argv);
  const reports = () => store.eventsOfKind("staging.owner-report");
  const owner = () => store.messagesOf(["owner"]);
  return { store, incident, tellOwner, tellLead, reports, owner, run, clock };
}

function send(text: string, extra: Record<string, unknown> = {}) {
  return { text, pane: false, ...extra };
}

test("a send to the owner that names no incident, card or request is a plain message", () => {
  const { store, incident } = fixture();
  try {
    incident();
    const em = store.getSession("em");
    const plainSend = prepareStagingDelivery(
      store,
      send("the release of today is done"),
      true,
      em,
      null,
      "owner",
    );
    expect(plainSend).toEqual({ ok: true, value: null });
    const supervised = prepareStagingDelivery(
      store,
      send("the release of today is done"),
      true,
      em,
      null,
      "tl:p",
      true,
    );
    expect(supervised.ok && supervised.value?.text).toContain("Staging failure for X-1");
  } finally {
    store.close();
  }
});

const routes: ("owner" | "lead")[] = ["owner", "lead"];
for (const route of routes) {
  test(`a send on the ${route} route keeps its text and adds one reference line`, async () => {
    const { store, incident, tellOwner, tellLead, reports, owner, clock } = fixture();
    try {
      const e = incident();
      const base = route === "owner" ? tellOwner : tellLead;
      // The owner push rate allows a few sends an hour.
      const tell = async (...argv: string[]) => {
        clock.advance(3_600_000);
        return base(...argv);
      };
      const stored = (id: string) => store.getMessage(Number(id))?.text ?? "";
      const idOf = (r: { out: string }) => r.out.match(/queued (\d+)/)?.[1] ?? "";
      const prefix = route === "lead" ? "SUMMARY\n" : "";
      const named = await tell(plain);
      expect(named.code).toBe(0);
      expect(stored(idOf(named))).toBe(`${prefix}${plain}\nIncident ${e}.`);
      expect(reports().at(-1)?.data).toMatchObject({ incident: e, message: Number(idOf(named)) });
      const explicit = await tell("SUMMARY a plain note", "--incident", String(e));
      expect(stored(idOf(explicit))).toBe(`${prefix}SUMMARY a plain note\nIncident ${e}.`);
      const byCard = await tell("SUMMARY a note", "--card", "X-1");
      expect(stored(idOf(byCard))).toBe(`${prefix}SUMMARY a note\nIncident ${e}.`);
      const byRequest = await tell("SUMMARY see req-77 now");
      expect(stored(idOf(byRequest))).toBe(`${prefix}SUMMARY see req-77 now\nIncident ${e}.`);
      const reply = await tell("SUMMARY reply text", "--reply-to", idOf(named));
      expect(stored(idOf(reply))).toBe(`${prefix}SUMMARY reply text\nIncident ${e}.`);
      const already = await tell(`SUMMARY done\nIncident ${e}.`);
      expect(stored(idOf(already))).toBe(`${prefix}SUMMARY done\nIncident ${e}.`);
      const free = await tell("SUMMARY nothing about it here");
      expect(stored(idOf(free))).toBe(`${prefix}SUMMARY nothing about it here`);
      expect(reports()).toHaveLength(5);
      expect(owner().length).toBeGreaterThan(5);
    } finally {
      store.close();
    }
  });
}

test("an Engineer is refused on the lead route", async () => {
  const { store, incident, run, reports } = fixture();
  try {
    incident();
    const sent = await run("eng", "tell", "lead", "SUMMARY X-1 is done");
    expect(sent.code).not.toBe(0);
    expect(reports()).toHaveLength(0);
  } finally {
    store.close();
  }
});

test("a send with evidence ends with the evidence line", async () => {
  const { store, incident, tellOwner, reports } = fixture();
  try {
    const e = incident();
    const observation = store.appendEvent("staging.observation", {
      card,
      incident: e,
      observation: {
        attempt: { environment: "stage", request: "req-77", step: "style-check", revision: commit },
        logReference: "log-1",
        outcome: { kind: "supported", cause: "rate limit", transient: true },
      },
    });
    const sent = await tellOwner(
      "SUMMARY see log",
      "--incident",
      String(e),
      "--evidence",
      String(observation),
    );
    expect(sent.code).toBe(0);
    const id = Number(sent.out.match(/queued (\d+)/)?.[1]);
    expect(store.getMessage(id)?.text).toBe(
      `SUMMARY see log\nIncident ${e}, evidence ${observation}.`,
    );
    expect(reports().at(-1)?.data).toMatchObject({ incident: e, evidence: observation });
  } finally {
    store.close();
  }
});

test("a text that is too long or empty is refused and nothing is stored", async () => {
  const { store, incident, tellOwner, reports, owner } = fixture();
  try {
    const e = incident();
    const long = `SUMMARY ${"x".repeat(MAX_PUSH_TEXT - 8)}`;
    const refused = await tellOwner(long, "--incident", String(e));
    expect(refused.code).not.toBe(0);
    expect(refused.err).toContain(String(MAX_PUSH_TEXT));
    expect(refused.err).toContain(String(long.length + `\nIncident ${e}.`.length));
    const empty = await tellOwner("", "--incident", String(e));
    expect(empty.code).not.toBe(0);
    expect(owner()).toHaveLength(0);
    expect(reports()).toHaveLength(0);
  } finally {
    store.close();
  }
});

test("two incidents: the named card selects, two request ids are refused", async () => {
  const { store, incident, tellOwner } = fixture();
  try {
    const other = CardId.parse("X-2");
    store.appendEvent("card.landed", { card: other, connection: "p", seq: 1, commit, repos: [] });
    const a = incident();
    const b = store.appendEvent("staging.failure", {
      card: other,
      project: "p",
      landing: 1,
      attempt: { ...attempt, request: "req-88" },
    });
    const one = await tellOwner("SUMMARY X-2 is stuck");
    expect(store.getMessage(Number(one.out.match(/queued (\d+)/)?.[1]))?.text).toBe(
      `SUMMARY X-2 is stuck\nIncident ${b}.`,
    );
    const both = await tellOwner("SUMMARY req-77 and req-88");
    expect(both.code).not.toBe(0);
    expect(both.err).toContain("use --incident");
    expect(a).not.toBe(b);
  } finally {
    store.close();
  }
});

test("an incident ends with a PASS or FAIL for its landing written after it, or a closed card", () => {
  const closed = (store: Store, state: string) =>
    store.upsertTrackerCard({
      connection: "p",
      linear_id: LinearId.parse("X-1"),
      title: "t",
      state_id: "s",
      state_name: state,
      url: "",
      refreshed_at: 1,
    });
  type Act = (
    store: Store,
    verdict: (v: "PASS" | "FAIL" | "CANNOT_JUDGE", sha?: string) => void,
  ) => void;
  const cases: [string, "before" | "after", Act, boolean][] = [
    ["no verdict", "after", () => {}, true],
    ["cannot judge", "after", (_s, v) => v("CANNOT_JUDGE"), true],
    ["another commit", "after", (_s, v) => v("PASS", "b".repeat(40)), true],
    ["pass before the incident", "before", (_s, v) => v("PASS"), true],
    ["pass", "after", (_s, v) => v("PASS"), false],
    ["fail", "after", (_s, v) => v("FAIL"), false],
    ["done", "after", (s) => closed(s, "Done"), false],
    ["canceled", "after", (s) => closed(s, "Canceled"), false],
  ];
  for (const [name, when, act, active] of cases) {
    const { store, incident, clock } = fixture();
    try {
      const verdict = (v: "PASS" | "FAIL" | "CANNOT_JUDGE", sha = commit) =>
        store.recordPmvVerdict(
          { card_id: card, commit_sha: sha, verdict: v, criteria: "[]" },
          usage,
        );
      if (when === "before") {
        act(store, verdict);
        clock.advance(10);
      }
      const e = incident();
      clock.advance(10);
      if (when === "after") act(store, verdict);
      expect([name, stagingIncident(store, e) !== null]).toEqual([name, active]);
    } finally {
      store.close();
    }
  }
});

test("a PASS ends the incident for a later send", async () => {
  const { store, incident, tellOwner, clock } = fixture();
  try {
    const e = incident();
    clock.advance(10);
    store.recordPmvVerdict(
      { card_id: card, commit_sha: commit, verdict: "PASS", criteria: "[]" },
      usage,
    );
    const sent = await tellOwner("SUMMARY text", "--incident", String(e));
    expect(sent.code).not.toBe(0);
    expect(sent.err).toContain("staging incident is stale");
  } finally {
    store.close();
  }
});
