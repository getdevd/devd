import { describe, expect, test } from "bun:test";
import { LinearId } from "../../../src/core/ids.ts";
import { C1, C2, C3, world } from "../../helpers/verify-landed-world.ts";

const MAIN_URL = "http://127.0.0.1:9/version";
const WEB_URL = "http://127.0.0.1:8/version";
const MAIN = { name: "local", base_url: "http://127.0.0.1:9", version_path: "/version" };
const WEB = {
  name: "web",
  base_url: "http://127.0.0.1:8",
  version_path: "/version",
  paths: ["web/**"],
};
const MIN = 60_000;

/** A world with a main page and a web surface; `pages` is what each serves, `paths` the landed files. */
function surfaced(
  pages: { main: string; web: string },
  paths: string[] | Error,
  environment: object = { ...MAIN, surfaces: [WEB] },
) {
  const w = world(C1, environment);
  const requests: string[] = [];
  Object.assign(w.ctx.seams, {
    // C3 descends from C1; C2 and anything else does not.
    descends: async (_repo: string, commit: string, deployed: string) =>
      deployed === C3 && commit === C1,
    changedPaths: async () => {
      if (paths instanceof Error) throw paths;
      return paths;
    },
    httpGet: async (url: string) => {
      requests.push(url);
      return { status: 200, body: url === WEB_URL ? pages.web : pages.main };
    },
  });
  w.engineer();
  w.land(C1);
  return { ...w, requests, pages };
}

const waitsOf = (w: ReturnType<typeof surfaced>) => w.store.cardEventsOfKind("A-1", "verify.waits");

describe("a landing waits for each surface it changed", () => {
  test("a web-only landing waits for the web surface, not the API", async () => {
    const w = surfaced({ main: C1, web: C2 }, ["web/src/a.tsx"]);
    await w.run();
    expect(w.spawned).toHaveLength(0);
    const waits = waitsOf(w);
    expect(waits).toHaveLength(1);
    expect(waits[0]?.data.surface).toBe("web");
    expect(String(waits[0]?.data.why)).toContain(WEB_URL);
    expect(w.requests).not.toContain(MAIN_URL);
  });

  test("a web page that serves a descendant starts the verifier, and the prompt names the surface", async () => {
    const w = surfaced({ main: C1, web: C3 }, ["web/src/a.tsx"]);
    await w.run();
    expect(w.spawned).toHaveLength(1);
    expect(w.spawned[0]?.join(" ")).toContain("http://127.0.0.1:8");
  });

  test("a card with web and API files waits for both", async () => {
    const both = ["web/src/a.tsx", "src/api/b.py"];
    const a = surfaced({ main: C2, web: C1 }, both);
    await a.run();
    expect(a.spawned).toHaveLength(0);
    expect(waitsOf(a)[0]?.data.surface).toBe("local");
    const b = surfaced({ main: C1, web: C2 }, both);
    await b.run();
    expect(b.spawned).toHaveLength(0);
    expect(waitsOf(b)[0]?.data.surface).toBe("web");
    const c = surfaced({ main: C1, web: C1 }, both);
    await c.run();
    expect(c.spawned).toHaveLength(1);
  });

  test("a card with no surface file uses the main surface only", async () => {
    const w = surfaced({ main: C1, web: C2 }, ["src/api/b.py"]);
    await w.run();
    expect(w.spawned).toHaveLength(1);
    expect(w.requests).not.toContain(WEB_URL);
  });

  test("a config with no surfaces reads no landed files", async () => {
    const w = surfaced({ main: C1, web: C2 }, ["web/src/a.tsx"], MAIN);
    let calls = 0;
    Object.assign(w.ctx.seams, {
      changedPaths: async () => {
        calls++;
        return [];
      },
    });
    await w.run();
    expect(calls).toBe(0);
    expect(w.spawned).toHaveLength(1);
  });

  test("a landed-files read that fails holds the start and reads no page", async () => {
    const w = surfaced({ main: C1, web: C1 }, new Error("boom"));
    await w.run();
    expect(w.spawned).toHaveLength(0);
    expect(w.requests).toHaveLength(0);
    expect(w.errors().join(" ")).toContain("unknown");
  });
});

describe("a long wait", () => {
  test("opens one blocker for the TL, with the read of the pass, and keeps reading", async () => {
    const w = surfaced({ main: C1, web: C2 }, ["web/src/a.tsx"]);
    const A = "e".repeat(40);
    const B = "f".repeat(40);
    w.pages.web = A;
    await w.run();
    w.pages.web = B;
    w.clock.advance(61 * MIN);
    await w.run();
    expect(w.store.eventsOfKind("verify.wait-long")).toHaveLength(1);
    w.clock.advance(MIN);
    await w.run();
    // One blocker, no message, however many passes follow.
    expect(w.told).toEqual([]);
    const held = w.store.listBlockers();
    expect(held).toHaveLength(1);
    expect(held[0]?.owner).toBe("tl:p");
    const text = held[0]?.detail ?? "";
    for (const part of ["web", WEB_URL, B, C1]) expect(text).toContain(part);
    expect(text).not.toContain(A);
    w.pages.web = C1;
    await w.run();
    expect(w.spawned).toHaveLength(1);
  });

  test("holds with no surfaces, and a failed read says no reply", async () => {
    const w = surfaced({ main: C2, web: C2 }, [], MAIN);
    await w.run();
    w.clock.advance(61 * MIN);
    await w.run();
    expect(w.told).toHaveLength(0);
    expect(w.store.listBlockers()).toHaveLength(1);
    expect(w.store.listBlockers()[0]?.owner).toBe("tl:p");
    expect(w.store.listBlockers()[0]?.detail).toContain(MAIN_URL);
    expect(w.store.listBlockers()[0]?.detail).toContain("local");
    expect(w.store.eventsOfKind("verify.wait-long")).toHaveLength(1);
    const x = surfaced({ main: C2, web: C2 }, [], MAIN);
    await x.run();
    Object.assign(x.ctx.seams, {
      httpGet: async () => {
        throw new Error("connection refused");
      },
    });
    x.clock.advance(61 * MIN);
    await x.run();
    expect(x.store.listBlockers()[0]?.detail).toContain("no reply (");
  });

  test("an installed environment gets no message", async () => {
    const w = world(C1, { name: "devd", installed: true });
    Object.assign(w.ctx.seams, { inTag: async () => [] });
    w.store.saveCardText({
      card_id: LinearId.parse("A-1"),
      connection: "c",
      title: "T",
      description:
        "## Acceptance criteria\n\nC1 | kind: post-deploy | actor: verifier | host: hq | output: /var/proofs/out.txt | assert: Live.\n",
      saved_at: 2,
    });
    w.engineer();
    w.land(C1);
    await w.run();
    w.clock.advance(61 * MIN);
    await w.run();
    expect(w.told).toHaveLength(0);
    expect(w.store.eventsOfKind("verify.wait-long")).toHaveLength(0);
  });
});
