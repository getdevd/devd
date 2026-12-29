/**
 * A word in the free output of a check is no proof of missing access. Real shell checks print 401
 * and 403 as line numbers, test names and HTTP errors and end with another code: the card is
 * ready. Only exit 78 or a named secret or variable is missing access. A request that its closer
 * closed without a grant lets the card start.
 */
import { expect, setDefaultTimeout, test } from "bun:test";
import { join } from "node:path";
import { closeOwnerNeed, meetOwnerNeed, unmetOwnerNeeds } from "../../../src/core/owner-need.ts";
import { Store } from "../../../src/core/store.ts";
import { preflightAdmits } from "../../../src/tick/preflight.ts";
import { childEnv } from "../../helpers/env.ts";
import { realClock } from "../../helpers/race.ts";
import { tempDir } from "../../helpers/tmp.ts";

setDefaultTimeout(60_000);

const card = (run: string): string =>
  `## Acceptance criteria\n\nC1 | kind: pre-merge | run: \`${run}\` | assert: check 1\n`;

const NOISY = [
  "echo 'src/a.ts:401: error' >&2; exit 1",
  "echo 'test: returns 403 for a guest' >&2; exit 1",
  "echo 'curl: (22) HTTP 401' >&2; exit 22",
  "echo 'HTTP 403 Forbidden' >&2; exit 22",
];

function rig() {
  const home = tempDir();
  const repo = tempDir();
  const store = Store.open(join(home, "devd.db"), realClock);
  if (!store.ok) throw new Error("store");
  const ctx = {
    env: childEnv(home, {}),
    store: store.value,
    life: { clock: realClock },
    preflightSeams: { platform: "darwin" },
    tell: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    failed: false,
    tally: {
      rows: 0,
      acted: 0,
      flags: 0,
      notices: 0,
      errors: 0,
      errorEvents: 0,
      unreachable: [],
      flagKeys: [],
    },
  };
  const admits = (id: string, text: string) =>
    preflightAdmits(ctx, "p", repo, id, text, 5, 0, 10_000);
  const events = (kind: string) => store.value.eventsOfKind(kind);
  const seed = (id: string, text: string) => {
    store.value.saveCardText({
      card_id: id,
      connection: "c",
      title: "t",
      description: text,
      saved_at: 1,
    });
    store.value.applySpecVerdict(id, store.value.cardState(id)?.text_rev ?? 0, "PASS");
  };
  return { store: store.value, admits, events, seed };
}

for (const [i, command] of NOISY.entries()) {
  test(`the numbers 401 and 403 in a failed check are no access need (${i + 1})`, async () => {
    const r = rig();
    r.seed("MOX-1", card(command));
    expect(await r.admits("MOX-1", card(command))).toBe(true);
    expect(r.events("preflight.result").map((e) => e.data.verdict)).toEqual(["ready"]);
    expect(r.events("owner_need.added")).toHaveLength(0);
  });
}

test("a check that ends with code 0 stores the result passes", async () => {
  const r = rig();
  const text = card("echo 'HTTP 401' >&2; exit 0");
  r.seed("MOX-1", text);
  expect(await r.admits("MOX-1", text)).toBe(false);
  expect(r.events("preflight.result").map((e) => e.data.verdict)).toEqual(["passes"]);
  expect(r.events("owner_need.added")).toHaveLength(0);
});

test("a closed request lets the card start with no grant and no second run", async () => {
  const r = rig();
  const text = card("exit 78");
  r.seed("MOX-1", text);
  expect(await r.admits("MOX-1", text)).toBe(false);
  const added = r.events("owner_need.added");
  expect(added).toHaveLength(1);
  expect(closeOwnerNeed(r.store, added[0]?.id ?? 0, "cos", "no access is missing")).toBe(true);
  expect(await r.admits("MOX-1", text)).toBe(true);
  expect(await r.admits("MOX-1", text)).toBe(true);
  expect(r.events("preflight.granted")).toHaveLength(0);
  expect(r.events("preflight.started")).toHaveLength(1);
  expect(r.events("owner_need.added")).toHaveLength(1);
  expect(unmetOwnerNeeds(r.store)).toHaveLength(0);
});

test("a met request stores the grant and runs the checks again", async () => {
  const r = rig();
  const text = card("exit 78");
  r.seed("MOX-1", text);
  expect(await r.admits("MOX-1", text)).toBe(false);
  const [need] = r.events("owner_need.added");
  expect(meetOwnerNeed(r.store, need?.id ?? 0, "owner")).toBe(true);
  await r.admits("MOX-1", text);
  expect(r.events("preflight.granted")).toHaveLength(1);
  expect(r.events("preflight.started")).toHaveLength(2);
});
