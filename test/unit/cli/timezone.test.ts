import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { realCliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { err, ok, type Result } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { depsFor, homeWith } from "../../helpers/hq-world.ts";

type Lookup = () => Promise<Result<{ timezone: string; city: string }, string>>;

const NO_LOOKUP =
  "no system time zone. A lookup sends this machine's IP address to the third-party service ipapi.co. Tell the owner, and run devd timezone propose --lookup only after the owner agrees. Else ask the owner for their city.\n";
const FAIL = "no proposal: ask the owner for their city.\n";

/** The row count of every table of the store file, by table name. */
function rowCounts(path: string): Record<string, number> {
  const db = new Database(path);
  try {
    const names = db
      .query("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      .all()
      .map((r) => String(Object.values(r ?? {})[0]));
    return Object.fromEntries(
      names.map((n) => [
        n,
        Number(Object.values(db.query(`SELECT count(*) FROM "${n}"`).get() ?? {})[0]),
      ]),
    );
  } finally {
    db.close();
  }
}

async function propose(
  args: string[],
  opts: { config?: object; zone?: string; lookup?: Lookup; clock?: FakeClock } = {},
) {
  const home = homeWith(opts.config ?? {});
  const file = join(home, ".devd", "config.json");
  const before = readFileSync(file);
  const storeFile = join(home, ".devd", "devd.db");
  const opened = Store.open(storeFile, new FakeClock(1_000));
  if (!opened.ok) throw new Error("store");
  opened.value.close();
  const rows = rowCounts(storeFile);
  let out = "";
  let errText = "";
  const calls = { zone: 0, lookup: 0 };
  const clock = opts.clock ?? new FakeClock(1_000);
  const base = depsFor(
    { home, clock },
    (t) => (out += t),
    (t) => (errText += t),
  );
  const code = await main(["timezone", ...args], {
    ...base,
    systemTimeZone: () => {
      calls.zone++;
      return opts.zone ?? "UTC";
    },
    timezoneLookup: async () => {
      calls.lookup++;
      return opts.lookup === undefined ? err("none") : opts.lookup();
    },
  });
  expect(readFileSync(file).equals(before)).toBe(true);
  expect(rowCounts(storeFile)).toEqual(rows);
  return { code, out, err: errText, calls };
}

test("a set em.timezone is printed and no seam is called", async () => {
  for (const args of [["propose"], ["propose", "--lookup"]]) {
    const r = await propose(args, {
      config: { em: { timezone: "Europe/London" } },
      zone: "Asia/Tokyo",
    });
    expect(r.out).toBe("set: Europe/London\n");
    expect(r.code).toBe(0);
    expect(r.calls).toEqual({ zone: 0, lookup: 0 });
  }
});

test("a system zone that is not UTC is proposed and no lookup runs", async () => {
  for (const args of [["propose"], ["propose", "--lookup"]]) {
    const r = await propose(args, { zone: "America/Chicago" });
    expect(r.out).toBe("proposal: America/Chicago (from this machine's system time zone)\n");
    expect(r.code).toBe(0);
    expect(r.calls.lookup).toBe(0);
  }
});

test("a UTC system zone without --lookup prints the consent text and calls no lookup", async () => {
  for (const zone of ["UTC", "Etc/UTC", ""]) {
    const r = await propose(["propose"], { zone });
    expect(r.out).toBe(NO_LOOKUP);
    expect(r.code).toBe(0);
    expect(r.calls.lookup).toBe(0);
  }
});

test("--lookup proposes the found zone, and each failure prints the failure line", async () => {
  const good = await propose(["propose", "--lookup"], {
    lookup: async () => ok({ timezone: "Asia/Kolkata", city: "Pune" }),
  });
  expect(good.out).toBe(
    "proposal: Asia/Kolkata (This machine looks like it's in Pune. Is that your time zone too?)\n",
  );
  expect(good.code).toBe(0);
  const bad: Lookup[] = [
    async () => err("timeout"),
    async () => ok({ timezone: "Not/AZone", city: "Pune" }),
    async () => ok({ timezone: "Asia/Kolkata", city: "" }),
  ];
  for (const lookup of bad) {
    const r = await propose(["propose", "--lookup"], { lookup });
    expect(r.out).toBe(FAIL);
    expect(r.code).toBe(1);
  }
});

const claude = {
  runner: () => {
    throw new Error("no session");
  },
};

/** A `fetch` that answers with `answer`; `preconnect` is the part of its type tests do not use. */
function fakeFetch(answer: (url: string, init: RequestInit) => Promise<Response>) {
  return Object.assign(
    async (url: string | URL | Request, init?: RequestInit) => answer(String(url), init ?? {}),
    { preconnect: () => {} },
  );
}

const silentFetch = fakeFetch(() => new Promise<Response>(() => {}));
const endlessBody = fakeFetch(async () =>
  Object.assign(new Response("", { status: 200 }), { text: () => new Promise<string>(() => {}) }),
);

test("the default lookup ends at 3 s on a silent fetch and on a body that never ends", async () => {
  for (const f of [silentFetch, endlessBody]) {
    const clock = new FakeClock(0);
    const pending = realCliDeps(f, claude, clock).timezoneLookup?.();
    await Promise.resolve();
    clock.advance(3_000);
    expect((await pending)?.ok).toBe(false);
  }
});

test("a lookup that hangs makes propose --lookup print the failure line and exit 1", async () => {
  const clock = new FakeClock(0);
  let out = "";
  const base = depsFor(
    { home: homeWith({}), clock },
    (t) => (out += t),
    () => {},
  );
  const run = main(["timezone", "propose", "--lookup"], {
    ...base,
    systemTimeZone: () => "UTC",
    timezoneLookup: realCliDeps(endlessBody, claude, clock).timezoneLookup,
  });
  for (let i = 0; i < 50 && clock.pendingTimers() === 0; i++) await Promise.resolve();
  clock.advance(3_000);
  expect(await run).toBe(1);
  expect(out).toBe(FAIL);
});

test("the default lookup reads timezone and city from ipapi.co", async () => {
  const urls: string[] = [];
  const f = fakeFetch(async (url) => {
    urls.push(url);
    return new Response('{"timezone":"Europe/London","city":"London"}', { status: 200 });
  });
  const r = await realCliDeps(f, claude, new FakeClock(0)).timezoneLookup?.();
  expect(r).toEqual({ ok: true, value: { timezone: "Europe/London", city: "London" } });
  expect(urls).toEqual(["https://ipapi.co/json/"]);
});

test("no subcommand and an extra argument exit 2 with a usage line", async () => {
  for (const args of [[], ["propose", "extra"]]) {
    const r = await propose(args);
    expect(r.code).toBe(2);
    expect(r.err).toContain("usage: devd timezone propose");
  }
});
