import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Config } from "../../../src/core/config.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { ok } from "../../../src/core/result.ts";
import { fallbackReviewer } from "../../../src/gates/review/fallback.ts";
import { isRateLimited, type ReviewerFactory } from "../../../src/gates/review/reviewer.ts";
import { VERDICT_SCHEMA } from "../../../src/gates/review/verdict.ts";
import { tempDir } from "../../helpers/tmp.ts";

/** The new modules load inside the tests, so a base without them fails by assertion. */
const mods = await Promise.all([
  import("../../../src/gates/review/provider.ts").catch(() => null),
  import("../../../src/cli/doctor-reviewers.ts").catch(() => null),
]);
const [providerMod, doctorMod] = mods;
const vertexReviewerWith: NonNullable<typeof providerMod>["vertexReviewerWith"] = (cfg) => {
  expect(providerMod?.vertexReviewerWith).toBeDefined();
  return providerMod?.vertexReviewerWith(cfg) ?? (() => never());
};
const openrouterReviewerWith: NonNullable<typeof providerMod>["openrouterReviewerWith"] = (cfg) => {
  expect(providerMod?.openrouterReviewerWith).toBeDefined();
  return providerMod?.openrouterReviewerWith(cfg) ?? (() => never());
};
const reviewerCredentials: NonNullable<typeof doctorMod>["reviewerCredentials"] = (c, e) => {
  expect(doctorMod?.reviewerCredentials).toBeDefined();
  return doctorMod?.reviewerCredentials(c, e) ?? [];
};
function never(): never {
  throw new Error("module missing");
}

const KEY = "sk-or-secret-value-123";
const TOKEN = "ya29.secret-token";
const PASS = JSON.stringify({ verdict: "PASS", findings: [] });
const FAIL = JSON.stringify({ verdict: "FAIL", findings: [] });

type Seen = { url: string; headers: Record<string, string>; body: Record<string, unknown> };

function fakeFetch(status: number, reply: unknown, seen: Seen[] = []) {
  const f = async (url: string, init: RequestInit) => {
    seen.push({
      url,
      headers: Object.fromEntries(new Headers(init.headers).entries()),
      body: JSON.parse(String(init.body)),
    });
    return new Response(JSON.stringify(reply), { status });
  };
  return f;
}

const gemini = (text: string) => ({
  candidates: [{ content: { parts: [{ text }] } }],
  usageMetadata: { promptTokenCount: 120, cachedContentTokenCount: 20, candidatesTokenCount: 30 },
});
const chat = (text: string) => ({
  choices: [{ message: { content: text } }],
  usage: { prompt_tokens: 50, completion_tokens: 7 },
});

function build(tool: "vertex" | "openrouter", status: number, reply: unknown, seen: Seen[] = []) {
  const clock = new FakeClock();
  const f = fakeFetch(status, reply, seen);
  const factory =
    tool === "vertex"
      ? vertexReviewerWith({
          fetch: f,
          project: "proj-1",
          region: "europe-west4",
          token: async () => ok(TOKEN),
        })
      : openrouterReviewerWith({
          fetch: f,
          keyVar: "MY_KEY",
          env: { MY_KEY: KEY },
          url: "http://fake/chat",
        });
  return {
    clock,
    reviewer: factory({
      clock,
      logger: new MemoryLogger(clock),
      tool,
      model: tool === "vertex" ? "gemini-neon" : "xiaomi/mimo-v2",
    }),
  };
}

describe("provider reviewers", () => {
  test("vertex posts to the model and region and returns the parsed verdict", async () => {
    const seen: Seen[] = [];
    const { reviewer } = build("vertex", 200, gemini(PASS), seen);
    const res = await reviewer.review("the prompt", { schema: VERDICT_SCHEMA });
    expect(seen[0]?.url).toContain("europe-west4-aiplatform.googleapis.com");
    expect(seen[0]?.url).toContain("/locations/europe-west4/");
    expect(seen[0]?.url).toContain("/projects/proj-1/");
    expect(seen[0]?.url).toContain("/models/gemini-neon:generateContent");
    expect(JSON.stringify(seen[0]?.body)).toContain("the prompt");
    expect(res.ok && res.value.structured).toEqual({ verdict: "PASS", findings: [] });
  });

  test("vertex uses the regional endpoint host for eu and us and the prefixed host otherwise", async () => {
    const hosts: string[] = [];
    for (const region of ["eu", "us", "global", "europe-west4"]) {
      const seen: Seen[] = [];
      const clock = new FakeClock();
      const reviewer = vertexReviewerWith({
        fetch: fakeFetch(200, gemini(PASS), seen),
        project: "proj-1",
        region,
        token: async () => ok(TOKEN),
      })({ clock, logger: new MemoryLogger(clock), tool: "vertex", model: "m" });
      await reviewer.review("p");
      hosts.push(new URL(seen[0]?.url ?? "http://none").host);
    }
    expect(hosts).toEqual([
      "aiplatform.eu.rep.googleapis.com",
      "aiplatform.us.rep.googleapis.com",
      "aiplatform.googleapis.com",
      "europe-west4-aiplatform.googleapis.com",
    ]);
  });

  test("openrouter sends the key from the named variable and returns a FAIL", async () => {
    const seen: Seen[] = [];
    const { reviewer } = build("openrouter", 200, chat(FAIL), seen);
    const res = await reviewer.review("p", { schema: VERDICT_SCHEMA });
    expect(seen[0]?.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(seen[0]?.body.model).toBe("xiaomi/mimo-v2");
    expect(res.ok && JSON.stringify(res.value.structured)).toContain("FAIL");
  });

  const tools: Array<"vertex" | "openrouter"> = ["vertex", "openrouter"];
  for (const tool of tools) {
    const reply = (t: string) => (tool === "vertex" ? gemini(t) : chat(t));

    test(`${tool}: a free-text reply is an error, not a pass`, async () => {
      const { reviewer } = build(tool, 200, reply("Looks good to me. PASS"));
      const res = await reviewer.review("p", { schema: VERDICT_SCHEMA });
      expect(res.ok).toBe(false);
    });

    test(`${tool}: 429 and quota replies are rate-limited, 500 is not`, async () => {
      const quota = await build(tool, 429, { error: { message: "slow down" } }).reviewer.review(
        "p",
      );
      const status = await build(tool, 400, {
        error: { status: "RESOURCE_EXHAUSTED", code: 400 },
      }).reviewer.review("p");
      const credits = await build(tool, 402, {
        error: { code: 402, message: "Insufficient credits" },
      }).reviewer.review("p");
      const server = await build(tool, 500, { error: { message: "boom 429" } }).reviewer.review(
        "p",
      );
      for (const r of [quota, status, credits]) expect(!r.ok && isRateLimited(r.error)).toBe(true);
      expect(!server.ok && isRateLimited(server.error)).toBe(false);
    });

    test(`${tool}: the call records token counts and the model`, async () => {
      const { reviewer } = build(tool, 200, reply(PASS));
      const res = await reviewer.review("p", { schema: VERDICT_SCHEMA });
      expect(res.ok && res.value.usage).toEqual(
        tool === "vertex"
          ? {
              input_tokens: 100,
              cache_read_tokens: 20,
              cache_creation_tokens: 0,
              output_tokens: 30,
            }
          : { input_tokens: 50, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 7 },
      );
      expect(reviewer.model).toBe(tool === "vertex" ? "gemini-neon" : "xiaomi/mimo-v2");
    });
  }

  test("a quota stop on the first reviewer moves the fallback to the next", async () => {
    const clock = new FakeClock();
    const logger = new MemoryLogger(clock);
    const make: ReviewerFactory = (d) =>
      d.tool === "vertex"
        ? vertexReviewerWith({
            fetch: fakeFetch(429, {}),
            project: "p",
            region: "global",
            token: async () => ok(TOKEN),
          })(d)
        : openrouterReviewerWith({
            fetch: fakeFetch(200, chat(PASS)),
            keyVar: "MY_KEY",
            env: { MY_KEY: KEY },
          })(d);
    const chain = fallbackReviewer(
      "code",
      [
        { tool: "vertex", model: "g" },
        { tool: "openrouter", model: "m" },
      ],
      make,
      { clock, logger },
    );
    const res = await chain.review("p", { schema: VERDICT_SCHEMA });
    expect(res.ok && res.value.by?.tool).toBe("openrouter");
  });

  test("the key is in no error, log, config or doctor text", async () => {
    const clock = new FakeClock();
    const logger = new MemoryLogger(clock);
    const factory = openrouterReviewerWith({
      fetch: fakeFetch(401, { error: { message: `bad key ${KEY}` } }),
      keyVar: "MY_KEY",
      env: { MY_KEY: KEY },
    });
    const res = await factory({ clock, logger, tool: "openrouter", model: "m" }).review("p");
    const config = Config.parse({
      review_tool: "openrouter",
      openrouter_key_var: "MY_KEY",
      reviewers: { default: [{ tool: "openrouter", model: "m" }] },
    });
    const doctor = reviewerCredentials(config, { MY_KEY: KEY });
    for (const text of [
      JSON.stringify(res),
      JSON.stringify(logger),
      JSON.stringify(config),
      JSON.stringify(doctor),
    ])
      expect(text).not.toContain(KEY);
    expect(doctor).toEqual([
      { name: "openrouter-key", ok: true, detail: "key variable MY_KEY is set" },
    ]);
  });

  test("doctor checks a login or key only for a configured reviewer", () => {
    expect(doctorMod?.reviewerCredentials).toBeDefined();
    expect(reviewerCredentials({}, {})).toEqual([]);
    const cfg = Config.parse({
      reviewers: { default: [{ tool: "vertex", model: "g" }, { tool: "codex" }] },
    });
    const [only] = reviewerCredentials(cfg, {});
    expect(only?.name).toBe("vertex-login");
    expect(only?.ok).toBe(false);
  });
});

describe("google token", () => {
  test("a user login is exchanged for a token; no login file falls back to the metadata server", async () => {
    const mod = await import("../../../src/gates/review/google-token.ts").catch(() => null);
    expect(mod?.googleToken).toBeDefined();
    const urls: string[] = [];
    const f = async (url: string) => {
      urls.push(url);
      return new Response(JSON.stringify({ access_token: "tok" }));
    };
    const dir = tempDir();
    const file = join(dir, "adc.json");
    writeFileSync(
      file,
      JSON.stringify({
        type: "authorized_user",
        client_id: "c",
        client_secret: "s",
        refresh_token: "r",
      }),
    );
    const clock = new FakeClock();
    const deps = { clock, logger: new MemoryLogger(clock) };
    const viaFile = await mod?.googleToken(f, { GOOGLE_APPLICATION_CREDENTIALS: file })(deps);
    const none = await mod?.googleToken(f, {})(deps);
    expect(viaFile).toEqual(ok("tok"));
    expect(none).toEqual(ok("tok"));
    expect(urls).toHaveLength(2);
    expect(urls[0]).toContain("oauth2.googleapis.com");
    expect(urls[1]).toContain("/service-accounts/default/token");
  });
});
