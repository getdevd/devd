import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { err } from "../../../src/core/result.ts";
import { tempDir } from "../../helpers/tmp.ts";

const mod = await import("../../../src/gates/review/google-token.ts").catch(() => null);
const providerMod = await import("../../../src/gates/review/provider.ts").catch(() => null);

const META_TOKEN = "meta-token-AAA";
const USER_TOKEN = "user-token-BBB";
const HOST = "127.0.0.1:9";

type Call = { url: string; headers: Record<string, string> };

function world(opts: { oauth?: number; metadata?: "ok" | "hang" | 500 } = {}) {
  const calls: Call[] = [];
  const f = (url: string, init: RequestInit) => {
    calls.push({ url, headers: Object.fromEntries(new Headers(init.headers)) });
    if (url.includes("oauth2.googleapis.com")) {
      const status = opts.oauth ?? 200;
      return Promise.resolve(
        new Response(JSON.stringify({ access_token: USER_TOKEN }), { status }),
      );
    }
    if (url.includes(HOST)) {
      const m = opts.metadata ?? "ok";
      if (m === "hang")
        return new Promise<Response>((_, reject) =>
          init.signal?.addEventListener("abort", () => reject(new Error("aborted"))),
        );
      if (m === 500) return Promise.resolve(new Response("no", { status: 500 }));
      return Promise.resolve(new Response(JSON.stringify({ access_token: META_TOKEN })));
    }
    return Promise.resolve(new Response(JSON.stringify({ candidates: [] })));
  };
  const clock = new FakeClock();
  const logger = new MemoryLogger(clock);
  return { calls, f, clock, logger };
}

function loginFile(kind: "good" | "wrong-type"): string {
  const file = join(tempDir(), "adc.json");
  const body =
    kind === "wrong-type"
      ? { type: "service_account" }
      : { type: "authorized_user", client_id: "c", client_secret: "s", refresh_token: "r" };
  writeFileSync(file, JSON.stringify(body));
  return file;
}

const token = (w: ReturnType<typeof world>, env: Record<string, string | undefined>) => {
  expect(mod?.googleToken).toBeDefined();
  return mod?.googleToken(w.f, { GCE_METADATA_HOST: HOST, ...env })({
    clock: w.clock,
    logger: w.logger,
  });
};

describe("google token from the metadata server", () => {
  test("with no login variable the token and project come from metadata and config", async () => {
    expect(providerMod?.vertexReviewerWith).toBeDefined();
    const w = world();
    const bodies: { url: string; auth: string | undefined }[] = [];
    const f = (url: string, init: RequestInit) => {
      if (url.includes("aiplatform")) {
        bodies.push({ url, auth: new Headers(init.headers).get("authorization") ?? undefined });
        return Promise.resolve(new Response("{}"));
      }
      return w.f(url, init);
    };
    const reviewer = providerMod?.vertexReviewerWith({
      fetch: f,
      project: "cfg-project",
      region: "eu",
      token: async (deps) => {
        expect(mod?.googleToken).toBeDefined();
        return mod?.googleToken(f, { GCE_METADATA_HOST: HOST })(deps) ?? err("no module");
      },
    })({ clock: w.clock, logger: w.logger, tool: "vertex", model: "m" });
    await reviewer?.review("p");
    const meta = w.calls.find((c) => c.url.includes(HOST));
    expect(meta?.headers["metadata-flavor"]).toBe("Google");
    expect(bodies[0]?.auth).toBe(`Bearer ${META_TOKEN}`);
    expect(bodies[0]?.url).toContain("/projects/cfg-project/");
    expect(w.logger.lines).toContainEqual(
      expect.objectContaining({ kind: "review_token", source: "metadata_server" }),
    );
  });

  test.each([
    ["a missing file", () => ({ GOOGLE_APPLICATION_CREDENTIALS: "/no/such/file.json" }), {}],
    ["an unreadable file (a directory)", () => ({ GOOGLE_APPLICATION_CREDENTIALS: tempDir() }), {}],
    [
      "a file that is not authorized_user",
      () => ({ GOOGLE_APPLICATION_CREDENTIALS: loginFile("wrong-type") }),
      {},
    ],
    [
      "an HTTP 400 from the token call",
      () => ({ GOOGLE_APPLICATION_CREDENTIALS: loginFile("good") }),
      { oauth: 400 },
    ],
  ])("falls back to metadata on %s", async (_name, env, opts) => {
    const w = world(opts);
    const res = await token(w, env());
    expect(res).toEqual({ ok: true, value: META_TOKEN });
  });

  test("a working login file is used first, with no metadata call", async () => {
    const w = world();
    const res = await token(w, { GOOGLE_APPLICATION_CREDENTIALS: loginFile("good") });
    expect(res).toEqual({ ok: true, value: USER_TOKEN });
    expect(w.calls.some((c) => c.url.includes(HOST))).toBe(false);
  });

  test("when both fail the error names both and holds no token", async () => {
    const w = world({ oauth: 400, metadata: 500 });
    const res = await token(w, { GOOGLE_APPLICATION_CREDENTIALS: loginFile("good") });
    expect(res?.ok).toBe(false);
    const text = JSON.stringify([res, w.logger.lines]);
    expect(text).toContain("HTTP 400");
    expect(text).toContain("metadata server answered HTTP 500");
    expect(text).not.toContain(META_TOKEN);
    expect(text).not.toContain(USER_TOKEN);
  });

  test("a metadata server that never replies ends the call at 3 seconds", async () => {
    const w = world({ metadata: "hang" });
    const pending = token(w, {});
    for (let i = 0; i < 20 && w.clock.pendingTimers() === 0; i++) await Promise.resolve();
    expect(w.clock.pendingTimers()).toBe(1);
    w.clock.advance(2_999);
    let done = false;
    pending?.then(() => {
      done = true;
    });
    await Promise.resolve();
    expect(done).toBe(false);
    w.clock.advance(1);
    const res = await pending;
    expect(res?.ok).toBe(false);
    expect(JSON.stringify(res)).toContain("metadata server");
  });
});
