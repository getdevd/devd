import { describe, expect, test } from "bun:test";
import type { LogEntry, LogQuery } from "../../../src/cli/staging-logs.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { err, ok } from "../../../src/core/result.ts";
import { tempDir } from "../../helpers/tmp.ts";

const loaded = await import("../../../src/cli/staging-logs.ts").catch(() => null);

function mod() {
  expect(loaded?.stagingLogsCommand).toBeDefined();
  if (loaded === null) throw new Error("src/cli/staging-logs.ts did not load");
  return loaded;
}

const NOW = Date.parse("2026-12-10T12:00:00Z");
const PROJECT = "test-project";
const SCOPE = { project: PROJECT, services: ["svc-a", "svc-b"] };
const POST = "57282282-b21b-4fea-8ca1-336849a05bdc";

function entry(at: string, extra: Partial<LogEntry> = {}): LogEntry {
  return { timestamp: at, severity: "INFO", textPayload: `done ${POST}`, ...extra };
}

async function runWith(args: string[], bySvc: Record<string, LogEntry[]> = {}) {
  const queries: LogQuery[] = [];
  let out = "";
  let errText = "";
  const code = await mod().stagingLogsCommand(
    args,
    {
      clock: new FakeClock(NOW),
      env: {},
      out: (t) => {
        out += t;
      },
      err: (t) => {
        errText += t;
      },
    },
    async (q) => {
      queries.push(q);
      return ok(bySvc[q.service] ?? []);
    },
    SCOPE,
  );
  return { code, out, errText, queries };
}

describe("devd staging-logs", () => {
  test("prints only entries with the post id: time, service, severity, message", async () => {
    const r = await runWith(["--post", POST], {
      "svc-b": [
        entry("2026-12-10T11:30:00Z", {
          jsonPayload: { message: "json hit", note: POST },
          textPayload: undefined,
        }),
        entry("2026-12-10T11:20:00Z", { textPayload: "other post", severity: "WARNING" }),
        entry("2026-12-10T11:10:00Z"),
      ],
      "svc-a": [entry("2026-12-10T11:40:00Z", { severity: "ERROR" })],
    });
    expect(r.code).toBe(0);
    expect(r.out.trim().split("\n")).toEqual([
      `2026-12-10T11:10:00Z svc-b INFO done ${POST}`,
      "2026-12-10T11:30:00Z svc-b INFO json hit",
      `2026-12-10T11:40:00Z svc-a ERROR done ${POST}`,
    ]);
    expect(r.queries.map((q) => [q.project, q.service])).toEqual([
      [PROJECT, "svc-a"],
      [PROJECT, "svc-b"],
    ]);
    expect(r.queries[0]?.filter).toContain("2026-12-10T11:00:00.000Z");
  });

  test("drops entries outside the window and keeps the newest lines at the limit", async () => {
    const r = await runWith(["--post", POST, "--limit", "2"], {
      "svc-b": [
        entry("2026-12-10T10:00:00Z"),
        entry("2026-12-10T11:01:00Z"),
        entry("2026-12-10T11:02:00Z"),
        entry("2026-12-10T11:03:00Z"),
      ],
    });
    expect(
      r.out
        .trim()
        .split("\n")
        .map((l) => l.slice(0, 20)),
    ).toEqual(["2026-12-10T11:02:00Z", "2026-12-10T11:03:00Z"]);
  });

  test("marker secrets print as the marker and appear nowhere", async () => {
    const secrets = [
      "BearerValue123456",
      "AIzaSyFakeKeyValue12345",
      "SigValue987654",
      "hunter2pass",
    ];
    const text = [
      `calling ${POST} with Authorization: Bearer ${secrets[0]}`,
      `key ${secrets[1]}`,
      `url https://storage.example/x.png?X-Goog-Signature=${secrets[2]}&X-Goog-Expires=60`,
      `{"secret": "${secrets[3]}", "ok": 1}`,
    ].join("\n");
    const r = await runWith(["--post", POST], {
      "svc-b": [entry("2026-12-10T11:30:00Z", { textPayload: text })],
    });
    expect(r.out).toContain(mod().REDACTED);
    for (const s of secrets) {
      expect(r.out).not.toContain(s);
      expect(r.errText).not.toContain(s);
    }
  });

  test("redact replaces a whole array or object under a secret key", () => {
    const r = mod().redact;
    const arr = r('{"api_keys": ["sk-aaaa", "bbbb2222"], "n": 1}');
    expect(arr).toBe(`{"api_keys": ${mod().REDACTED}, "n": 1}`);
    const obj = r("secret={'a': 'x,y', 'b': ['z']} tail");
    expect(obj).toBe(`secret=${mod().REDACTED} tail`);
    expect(r('token: ["a", "b')).toBe(`token: ${mod().REDACTED}`);
  });

  test("redact leaves ordinary text and unsigned URLs alone", () => {
    expect(mod().redact("scene template chosen https://a.example/p?page=2")).toBe(
      "scene template chosen https://a.example/p?page=2",
    );
    expect(mod().redact("api_key=abc123 next")).toBe(`api_key=${mod().REDACTED} next`);
  });

  test("refuses unsafe input with a reason and sends no query", async () => {
    for (const args of [
      ["--post", 'abc"; DROP'],
      ["--post", "short"],
      ["--post", POST, "--since", "25h"],
      ["--post", POST, "--since", "1441m"],
      ["--post", POST, "--limit", "1001"],
      ["--post", POST, "--limit", "0"],
    ]) {
      const r = await runWith(args);
      expect(r.code).not.toBe(0);
      expect(r.errText).toContain("refused");
      expect(r.queries).toEqual([]);
    }
  });

  test("refuses with the key to set when staging_logs is unset, with no query", async () => {
    const home = tempDir();
    let errText = "";
    let queried = false;
    const code = await mod().stagingLogsCommand(
      ["--post", POST],
      {
        clock: new FakeClock(NOW),
        env: { DEVD_HOME: home },
        out: () => {},
        err: (t) => {
          errText += t;
        },
      },
      async () => {
        queried = true;
        return ok([]);
      },
    );
    expect(code).toBe(1);
    expect(errText).toContain("set staging_logs.project in config.json");
    expect(queried).toBe(false);
  });

  test("a failed read fails the command with the reason", async () => {
    let errText = "";
    const code = await mod().stagingLogsCommand(
      ["--post", POST],
      {
        clock: new FakeClock(NOW),
        env: {},
        out: () => {},
        err: (t) => {
          errText += t;
        },
      },
      async () => err("Cloud Logging answered HTTP 403"),
      SCOPE,
    );
    expect(code).toBe(1);
    expect(errText).toContain("HTTP 403");
  });
});
