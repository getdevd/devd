/**
 * A real run of the owner channel: the real `devd` CLI in a temporary HOME, against a local
 * fake transport process. Usage: bun scripts/e2e/owner-transport-run.ts [out-file]
 *
 * It runs twice, once per implementation:
 *   http      `owner_push.transport_url` names the fake transport (POST /send, POST /receive).
 *   telegram  `owner_push.telegram_file` names a token file, and DEVD_TELEGRAM_API names a fake Bot API.
 * Each run: an EM session raises one owner ask with `devd ask owner`; a tick (`devd poll`)
 * sends it once; a reply posted to the fake reaches the EM through `devd inbox`; a second
 * tick sends nothing. Each step prints one line. The exit code is 0 only when every check holds.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { systemClock } from "../../src/core/clock.ts";
import { MemoryLogger } from "../../src/core/log.ts";
import { run } from "../../src/core/run.ts";
import { Store } from "../../src/core/store.ts";
import { hashSessionSecret } from "../../src/sessions/secret.ts";

const ROOT = join(import.meta.dir, "../..");
const MAIN = join(ROOT, "src/cli/main.ts");
const EM = "00000000-0000-4000-8000-0000000000e1";
const SECRET = "owner-transport-run-secret";
const ASK = "RELEASE: may the team spend up to 50 USD on a provider trial?";

type Sent = { text: string; ask?: number; replyTo?: number };
type Reply = { id: number; text: string; replyTo: number };

type Handler = (body: Record<string, unknown>, state: State) => unknown;
type State = { sent: Sent[]; replies: Reply[] };

const fromOf = (v: unknown) => (typeof v === "number" ? v : 0);

/** The routes of the HTTP transport protocol of `owner_push.transport_url`. */
const HTTP_ROUTES: Record<string, Handler> = {
  "/send": (body, { sent }) => {
    sent.push({ text: String(body.text) });
    return { ok: true, id: 100 + sent.length };
  },
  "/receive": (body, { replies }) => {
    const from = fromOf(body.cursor);
    const got = replies
      .filter((r) => r.id >= from)
      .map((r) => ({ id: r.id, cursor: r.id + 1, text: r.text, reply_to: r.replyTo }));
    return { ok: true, replies: got, next: got.at(-1)?.cursor ?? from, epoch: "e1" };
  },
};

/** The routes of a fake Telegram Bot API, matched by the last path segment. */
const TELEGRAM_ROUTES: Record<string, Handler> = {
  sendMessage: (body, { sent }) => {
    sent.push({ text: String(body.text) });
    return { ok: true, result: { message_id: 200 + sent.length } };
  },
  getUpdates: (body, { replies }) => ({
    ok: true,
    result: replies
      .filter((r) => r.id >= fromOf(body.offset))
      .map((r) => ({
        update_id: r.id,
        message: {
          message_id: 300 + r.id,
          chat: { id: "chat" },
          text: r.text,
          reply_to_message: { message_id: r.replyTo },
        },
      })),
  }),
};

/** The fake transport: records each send and serves the replies the run posts. */
function fakeTransport(kind: "http" | "telegram") {
  const state: State = { sent: [], replies: [] };
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      const body: Record<string, unknown> = await req.json();
      if (path === "/_reply") {
        state.replies.push({
          id: state.replies.length + 1,
          text: String(body.text),
          replyTo: Number(body.reply_to),
        });
        return Response.json({ ok: true });
      }
      const route =
        kind === "http" ? HTTP_ROUTES[path] : TELEGRAM_ROUTES[path.split("/").at(-1) ?? ""];
      return route === undefined
        ? new Response("unknown", { status: 404 })
        : Response.json(route(body, state));
    },
  });
  const base = `http://127.0.0.1:${server.port}`;
  const reply = (text: string, replyTo: number) =>
    fetch(`${base}/_reply`, { method: "POST", body: JSON.stringify({ text, reply_to: replyTo }) });
  return { base, sent: state.sent, server, reply };
}

type Cli = { code: number; out: string };

/** Runs one real `devd` command in `home`; `env` adds to its environment. */
async function devd(home: string, env: Record<string, string>, args: string[]): Promise<Cli> {
  const result = await run(
    {
      cmd: process.execPath,
      args: [MAIN, ...args],
      purpose: "owner transport run",
      timeoutMs: 60_000,
      env: { PATH: process.env.PATH ?? "", HOME: home, ...env },
    },
    { clock: systemClock, logger: new MemoryLogger(systemClock) },
  );
  if (!result.ok) return { code: -1, out: result.error.kind };
  return { code: result.value.exitCode ?? -1, out: `${result.value.stdout}${result.value.stderr}` };
}

const lines: string[] = [];
let failed = false;
function check(label: string, ok: boolean, detail = ""): void {
  failed ||= !ok;
  const line = `${ok ? "PASS" : "FAIL"} ${label}${detail === "" ? "" : `: ${detail}`}`;
  lines.push(line);
  process.stdout.write(`${line}\n`);
}

async function scenario(kind: "http" | "telegram"): Promise<void> {
  const home = mkdtempSync(join(tmpdir(), `devd-owner-transport-${kind}-`));
  const fake = fakeTransport(kind);
  try {
    mkdirSync(join(home, ".devd"), { recursive: true });
    const config: Record<string, unknown> = { em: { quiet_start: "10:00", quiet_end: "10:00" } };
    const env: Record<string, string> = {};
    if (kind === "http") config.owner_push = { transport_url: fake.base };
    else {
      const file = join(home, "telegram.json");
      writeFileSync(file, JSON.stringify({ token: "fake-token", chat_id: "chat" }));
      config.owner_push = { telegram_file: file };
      env.DEVD_TELEGRAM_API = fake.base;
    }
    writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(config));
    const store = Store.open(join(home, ".devd", "devd.db"), systemClock);
    if (!store.ok) throw new Error(store.error.kind);
    store.value.insertSession({
      session_id: EM,
      name: "em",
      role: "em",
      card_id: null,
      project: null,
      machine: "hq",
      runtime: "fake",
      handle: EM,
      cwd: "/w",
      status: "running",
      started_at: 1,
      secret_hash: hashSessionSecret(SECRET),
    });
    store.value.close();
    const asEm = { ...env, DEVD_SESSION_ID: EM, DEVD_SESSION_SECRET: SECRET, DEVD_ROLE: "em" };

    const tag = (s: string) => `[${kind}] ${s}`;
    await devd(home, env, ["poll"]); // records the start point of the owner push
    const ask = await devd(home, asEm, [
      "ask",
      "owner",
      "--class",
      "money",
      "--default",
      "do not spend",
      ASK,
    ]);
    check(
      tag("devd ask owner exits 0"),
      ask.code === 0,
      `exit ${ask.code}: ${ask.out.trim().slice(0, 200)}`,
    );
    const first = await devd(home, env, ["poll"]);
    check(
      tag("first tick sent the ask once"),
      fake.sent.length === 1 && fake.sent[0]?.text === ASK,
      `sent ${fake.sent.length}, tick exit ${first.code}`,
    );
    await fake.reply("yes, approved", kind === "http" ? 101 : 201);
    await devd(home, env, ["poll"]);
    const inbox = await devd(home, asEm, ["inbox"]);
    check(
      tag("the reply reached the asking session through devd inbox"),
      inbox.out.includes("yes, approved"),
      inbox.out.trim().slice(0, 120),
    );
    await devd(home, env, ["poll"]);
    const again = await devd(home, asEm, ["inbox"]);
    check(tag("a second tick sent nothing new"), fake.sent.length === 1, JSON.stringify(fake.sent));
    check(tag("the reply was delivered once"), again.out.split("yes, approved").length <= 2, "");
  } finally {
    fake.server.stop(true);
    rmSync(home, { recursive: true, force: true });
  }
}

await scenario("http");
await scenario("telegram");
const outFile = Bun.argv[2];
if (outFile !== undefined) writeFileSync(outFile, `${lines.join("\n")}\n`);
process.exit(failed ? 1 : 0);
