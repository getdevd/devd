import { join } from "node:path";
import { z } from "zod";
import { inCallScope } from "../core/call-scope.ts";
import { devdHome, loadConfig, readOwnerPromptPolicy } from "../core/config.ts";
import { answerFromOwnerText } from "../core/owner-answer.ts";
import { guidanceFor, readGuidance } from "../core/owner-guidance.ts";
import { MessageRow, OWNER_RECENT_MS, SessionRole, type SessionRow, Store } from "../core/store.ts";
import { callerOf } from "../messages/address.ts";
import { parseHookInput } from "../sessions/claude/hook-input.ts";
import { promptSha } from "../sessions/first-prompt.ts";
import { dueMail } from "../tick/due-mail.ts";
import { type CliDeps, EXIT_HQ_MISMATCH } from "./deps.ts";
import { type HqCall, hqCallOf } from "./hq-call.ts";
import { listing, readerOf } from "./message-listing.ts";

/** How long the prompt hook, and each check of the Stop hook, waits for HQ. */
const HQ_CHECK_MS = 5_000;
/** The longest a state change on HQ may take: the call. */
const HQ_STATE_MS = 55_000;
/** The longest one call to HQ may take inside the Stop hook. */
const HQ_CALL_LIMIT_MS = 60_000;
/** The longest the whole Stop hook may run. Claude Code stops it at 600 s too. */
const HOOK_LIMIT_MS = 600_000;
/** The variable that makes a hook on HQ answer a worker's call instead of its own event. */
const HQ_STATE_VAR = "DEVD_HQ_STATE";

/** HQ reports session state; message delivery belongs to tick and explicit inbox reads. */
const HqReply = z.strictObject({
  messages: z.array(MessageRow),
  /** The ids of `messages` that are due for the session: they started this turn. */
  due: z.array(z.number().int().positive()).optional(),
  blocks_in_row: z.number().int().nonnegative().nullable(),
  nudge: z.string().nullable().optional(),
  stopping: z.boolean().optional(),
  /** True when `operator.enabled` is on at HQ. */
  operator: z.boolean().optional(),
  continuation: z.object({ actor: z.string(), instruction: z.string() }).nullable().optional(),
});
type HqReply = z.infer<typeof HqReply>;

/** Writes HQ's refusal of a version mismatch to stderr, once per hook invocation. */
type Refusals = (res: Awaited<ReturnType<HqCall>>) => void;

function refusalsTo(deps: CliDeps): Refusals {
  let written = false;
  return (res) => {
    if (written || !res.ok || res.value.exitCode !== EXIT_HQ_MISMATCH) return;
    written = true;
    const text = res.value.stderr.trim();
    deps.err(`${text === "" ? "devd: refused: HQ speaks another protocol" : text}\n`);
  };
}

/** A limit of the Stop hook passed: the step that did not return and the limit in ms. */
class HookTimeout extends Error {
  constructor(step: string, limitMs: number) {
    super(`devd stop hook: ${step} did not return in ${limitMs / 1000} s`);
  }
}

/**
 * The time limits of one Stop hook. A step in progress that passes its own limit, or the
 * hook passing its limit, rejects the step with a HookTimeout and kills the children the
 * hook started. After that no step runs.
 */
type Guard = {
  step<T>(name: string, work: () => Promise<T>, limitMs?: number): Promise<T>;
  close(): void;
};

function guardOf(deps: CliDeps): Guard {
  const abort = new AbortController();
  let current: string | null = null;
  let expired: HookTimeout | null = null;
  let fire: (e: HookTimeout) => void = () => {};
  const late = new Promise<never>((_, reject) => {
    fire = reject;
  });
  late.catch(() => {});
  const trip = (step: string, limitMs: number) => {
    if (expired !== null) return;
    expired = new HookTimeout(step, limitMs);
    abort.abort();
    fire(expired);
  };
  const cancelHook = deps.clock.timer(HOOK_LIMIT_MS, () => trip(current ?? "hook", HOOK_LIMIT_MS));
  const guarded = async <T>(name: string | null, work: Promise<T>, limitMs?: number) => {
    const cancel =
      limitMs === undefined
        ? () => {}
        : deps.clock.timer(limitMs, () => trip(name ?? "hook", limitMs));
    try {
      const value = await Promise.race([work, late]);
      if (expired !== null) throw expired;
      return value;
    } finally {
      cancel();
      current = null;
    }
  };
  return {
    step: (name, work, limitMs) => {
      if (expired !== null) return Promise.reject(expired);
      current = name;
      const scope = { signal: abort.signal, label: name, limitMs: limitMs ?? HOOK_LIMIT_MS };
      return guarded(name, inCallScope(scope, work), limitMs);
    },
    close: cancelHook,
  };
}

/** Runs one Stop hook body under a Guard. A limit ends it with one line on stderr and exit 0. */
async function guardedStop(deps: CliDeps, body: (g: Guard) => Promise<void>): Promise<void> {
  const g = guardOf(deps);
  try {
    await body(g);
  } catch (e) {
    if (!(e instanceof HookTimeout)) throw e;
    deps.err(`${e.message}\n`);
  } finally {
    g.close();
  }
}

/** Asks HQ for the session's pending messages; null when HQ cannot be reached or answers badly. */
async function checkHq(
  hq: HqCall,
  event: "Stop" | "UserPromptSubmit",
  refused: Refusals,
): Promise<HqReply | null> {
  try {
    const res = await hq(["hook", event], {
      timeoutMs: HQ_CHECK_MS,
      env: { [HQ_STATE_VAR]: event === "Stop" ? "check" : "prompt" },
    });
    refused(res);
    if (!res.ok || res.value.exitCode !== 0) return null;
    const parsed = HqReply.safeParse(JSON.parse(res.value.stdout));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** Sets one state of the session on HQ. A call that fails changes nothing and is not an error. */
async function stateOnHq(hq: HqCall, op: string, refused: Refusals): Promise<void> {
  try {
    refused(await hq(["hook", "Stop"], { timeoutMs: HQ_STATE_MS, env: { [HQ_STATE_VAR]: op } }));
  } catch {
    // The hook goes on: HQ keeps the old value.
  }
}

/** What the prompt hook tells the owner when the session is marked as being stopped. */
const STOPPING_TEXT = "This session is being stopped as idle; the TL decides whether to resume it.";

/** Blocks the prompt: Claude Code drops it and shows the reason. */
function blockPrompt(deps: CliDeps): void {
  deps.out(`${JSON.stringify({ decision: "block", reason: STOPPING_TEXT })}\n`);
}

/** Sets the one state of the session row that a worker's op names; an unknown op changes nothing. */
function applyState(op: string, store: Store, id: string, deps: CliDeps): void {
  const blocks = /^block:([0-9]+)$/.exec(op);
  const wake = parseWakeOp(op);
  if (wake !== null) store.recordTlWake(id, wake.ids, wake.delivery, wake.pending);
  else if (op === "waiting") store.setSessionLive(id, "waiting-in-hook");
  else if (op === "idle") {
    store.setSessionLive(id, "running");
    store.setIdleSince(id, deps.clock.now());
  } else if (op === "reset") store.setBlocksInRow(id, 0);
  else if (blocks?.[1] !== undefined) {
    store.setBlocksInRow(id, Number(blocks[1]));
    store.setSessionLive(id, "running");
    store.setIdleSince(id, null);
  }
}

/**
 * Checks the caller and writes the state in one store write transaction. It takes no sessions
 * lock: a tick holds that lock for its whole pass, so a wait for it dropped the write. The
 * write transaction orders it against `acceptPrompt` and `markStopping`.
 */
async function setState(op: string, store: Store, id: string, deps: CliDeps): Promise<void> {
  store.atomicallyNow(() => {
    if (!callerOf(deps.env, store).ok) return;
    applyState(op, store, id, deps);
  });
}

/**
 * Answers a worker's call on HQ. `prompt` returns pending messages for wake accounting and the
 * block count; the others set one state of the session row. The call changes nothing for
 * a session without a row.
 */
async function answerWorker(op: string, deps: CliDeps): Promise<void> {
  const opened = openStore(deps);
  if (opened === null) return;
  const { store, id } = opened;
  try {
    const caller = callerOf(deps.env, store);
    const row = store.getSession(id);
    if (!caller.ok || row === null) {
      if (op === "check" || op === "prompt")
        deps.out(`${JSON.stringify({ messages: [], blocks_in_row: null })}\n`);
      return;
    }
    const accepted = op !== "prompt" || store.acceptPrompt(id);
    if (!accepted)
      deps.out(
        `${JSON.stringify({ messages: [], blocks_in_row: row.blocks_in_row, stopping: true })}\n`,
      );
    else if (op === "check")
      deps.out(`${JSON.stringify({ messages: [], blocks_in_row: row.blocks_in_row })}\n`);
    else if (op === "prompt")
      deps.out(
        `${JSON.stringify({ ...promptMail(store, row, caller.value.owned, deps), blocks_in_row: row.blocks_in_row, operator: store.operatorOn })}\n`,
      );
    else await setState(op, store, id, deps);
  } finally {
    store.close();
  }
}

/** The delivery name, due message ids and pending count of a `wake:` op; null for any other op. */
function parseWakeOp(op: string): { delivery: string; ids: number[]; pending: number } | null {
  const m = /^wake:([0-9a-f-]+):(none|[0-9]+(?:,[0-9]+)*)(?::([0-9]+))?$/.exec(op);
  if (m?.[1] === undefined || m[2] === undefined) return null;
  const ids = m[2] === "none" ? [] : m[2].split(",").map(Number);
  return { delivery: m[1], ids, pending: m[3] === undefined ? ids.length : Number(m[3]) };
}

/** The idempotent HQ operation for one prompt's wake accounting. */
function wakeOp(due: readonly number[], pending: number, delivery: string): string {
  return `wake:${delivery}:${due.length === 0 ? "none" : due.join(",")}:${pending}`;
}

/**
 * What a prompt of a standing session reads: every pending message of the session and the ids
 * of those due for it. A session that is not a team lead or the EM has none due.
 */
function promptMail(
  store: Store,
  row: SessionRow,
  owned: readonly string[],
  deps: CliDeps,
): { messages: MessageRow[]; due: number[] } {
  if (row.role !== "tl" && row.role !== "em")
    return { messages: store.pendingMessages(owned), due: [] };
  const config = loadConfig(join(devdHome(deps.env), "config.json"));
  const { pending, due } = dueMail(store, row, config.ok ? config.value : {}, deps.clock.now());
  return { messages: pending, due: due.map((m) => m.id) };
}

async function wakeOnHq(hq: HqCall, op: string, refused: Refusals): Promise<void> {
  for (let n = 0; n < 3; n++) {
    try {
      const res = await hq(["hook", "Stop"], {
        timeoutMs: HQ_STATE_MS,
        env: { [HQ_STATE_VAR]: op },
      });
      refused(res);
      if (res.ok && res.value.exitCode === 0) return;
    } catch {
      // A retry uses the same delivery id and cannot count the wake twice.
    }
  }
}

/** A message is human when its sender is exactly `owner`. Any other sender is non-human. */
export function isHumanMessage(m: Pick<MessageRow, "from_addr">): boolean {
  return m.from_addr === "owner";
}

type Open = { readonly store: Store; readonly id: string; readonly addrs: readonly string[] };

/** Opens the store for a devd session; null outside a session or when it cannot be opened. */
export function openStore(deps: CliDeps): { readonly store: Store; readonly id: string } | null {
  const id = deps.env.DEVD_SESSION_ID ?? "";
  if (id === "") return null;
  const home = devdHome(deps.env);
  const config = loadConfig(join(home, "config.json"));
  const path = (config.ok ? config.value.db_path : undefined) ?? join(home, "devd.db");
  const store = Store.openAt(path, config.ok ? config.value : undefined, deps.clock);
  return store.ok ? { store: store.value, id } : null;
}

/** Opens the store for a devd session whose row exists; null otherwise. */
function openSession(deps: CliDeps): Open | null {
  const opened = openStore(deps);
  if (opened === null) return null;
  const caller = callerOf(deps.env, opened.store);
  if (!caller.ok) {
    opened.store.close();
    return null;
  }
  return { ...opened, addrs: caller.value.owned };
}

/** The Stop hook reports idle state without delivering messages or holding the turn. */
export async function stopHook(deps: CliDeps): Promise<void> {
  const worker = deps.env[HQ_STATE_VAR] ?? "";
  if (worker !== "") return answerWorker(worker, deps);
  return guardedStop(deps, async (g) => {
    const hq = hqCallOf(deps);
    if (hq !== null) {
      await g.step("stateOnHq", () => stateOnHq(hq, "idle", refusalsTo(deps)), HQ_CALL_LIMIT_MS);
      return;
    }
    const opened = openSession(deps);
    if (opened === null) return;
    try {
      // The page may have changed in this turn: reading it stores the new version.
      if (deps.env.DEVD_ROLE === "em") readGuidance(opened.store, devdHome(deps.env));
      await setState("idle", opened.store, opened.id, deps);
    } finally {
      opened.store.close();
    }
  });
}

/** The session name and event fields the runner's environment gives, or null when it is incomplete. */
function ownerOf(env: CliDeps["env"]) {
  const role = SessionRole.safeParse(env.DEVD_ROLE);
  if (!role.success) return null;
  const card = env.DEVD_CARD ?? "";
  const project = env.DEVD_PROJECT ?? "";
  switch (role.data) {
    case "em":
      return { name: "em", fields: { role: "em" } };
    case "operator":
      return { name: "ops", fields: { role: "operator" } };
    case "tl":
      return project === "" ? null : { name: `tl:${project}`, fields: { role: "tl", project } };
    case "engineer":
      if (card === "") return null;
      return {
        name: `${env.DEVD_VERIFIER === "1" ? "ver" : "eng"}:${card}`,
        fields: { role: "engineer", card },
      };
    default:
      return null;
  }
}

/**
 * Stores one `owner_prompt` event for a prompt the owner typed. Compare-and-clear on the
 * hash: the first prompt the hook sees clears the row. One equal to the message devd gave
 * the session stores nothing; any other prompt (or a later one with the same text) stores
 * one event.
 * Input that is not from this session records nothing. Returns the text of an Engineer
 * prompt that was stored, for the worker to send to HQ; null otherwise.
 */
function recordOwnerPrompt(
  opened: { readonly store: Store; readonly id: string },
  raw: string,
  deps: CliDeps,
): string | null {
  const input = parseHookInput(raw);
  if (!input.ok || input.value.session_id !== opened.id) return null;
  const prompt = input.value.prompt;
  const owner = ownerOf(deps.env);
  if (typeof prompt !== "string" || owner === null) return null;
  // The runtime sends a task notification as a prompt; no person typed it.
  if (prompt.startsWith("<task-notification>")) return null;
  if (opened.store.consumeFirstPrompt(owner.name, promptSha(prompt))) return null;
  const row = opened.store.getSession(opened.id);
  if (row !== null && (row.role === "tl" || row.role === "em" || row.role === "operator")) {
    const home = devdHome(deps.env);
    // Before the store call: with the prompt policy off that call stores no text.
    answerFromOwnerText(opened.store, prompt, { requireReplyWord: true });
    opened.store.recordOwnerPrompt(
      {
        uid: crypto.randomUUID(),
        session_id: opened.id,
        role: row.role,
        project: row.project ?? "",
        card_id: null,
        text: prompt,
      },
      () => readOwnerPromptPolicy(home),
    );
    return null;
  }
  opened.store.appendEvent("owner_prompt", {
    session: opened.id,
    ...owner.fields,
    prompt_length: prompt.length,
    source: "person",
  });
  return owner.fields.role === "engineer" ? prompt : null;
}

/** How long a worker tries to hand one owner prompt to HQ, in ms. */
const OWNER_PROMPT_DEADLINE_MS = 10_000;
/** The most calls for one prompt: the first and two retries. */
const OWNER_PROMPT_ATTEMPTS = 3;

const OwnerPromptReply = z.strictObject({
  status: z.enum(["stored", "duplicate", "off", "zero-retention"]),
});

/** One call to HQ, cancelled at `ms`; a reply that comes later is ignored. True on a valid reply. */
async function ownerPromptAttempt(
  hq: HqCall,
  args: readonly string[],
  text: string,
  ms: number,
  deps: CliDeps,
): Promise<boolean> {
  let cancel = (): void => {};
  const late = new Promise<false>((resolve) => {
    cancel = deps.clock.timer(ms, () => resolve(false));
  });
  const call = hq(args, { timeoutMs: ms, stdin: text }).then(
    (res) => {
      if (!res.ok || res.value.exitCode !== 0) return false;
      const out = res.value.stdout;
      const line = out.endsWith("\n") ? out.slice(0, -1) : out;
      if (line === "" || line.includes("\n")) return false;
      try {
        return OwnerPromptReply.safeParse(JSON.parse(line)).success;
      } catch {
        return false;
      }
    },
    () => false,
  );
  try {
    return await Promise.race([call, late]);
  } finally {
    cancel();
  }
}

/**
 * Hands one Engineer prompt to HQ. The same `uid` goes in every attempt, so HQ stores the
 * prompt once. The text lives in memory only. After the last failed attempt, or at the
 * deadline, the text is dropped and one `session.owner-prompt-lost` event (no text) is
 * written to the local store.
 */
async function sendEngineerPrompt(
  hq: HqCall,
  text: string,
  opened: { readonly store: Store; readonly id: string },
  deps: CliDeps,
): Promise<void> {
  const uid = crypto.randomUUID();
  const card = deps.env.DEVD_CARD ?? "";
  const args = [
    "hq",
    "owner-prompt",
    "--session",
    opened.id,
    "--role",
    "engineer",
    "--project",
    deps.env.DEVD_PROJECT ?? "",
    "--card",
    card,
    "--uid",
    uid,
    "--source",
    "person",
  ];
  const start = deps.clock.now();
  for (let attempt = 0; attempt < OWNER_PROMPT_ATTEMPTS; attempt++) {
    const left = OWNER_PROMPT_DEADLINE_MS - (deps.clock.now() - start);
    if (left <= 0) break;
    if (await ownerPromptAttempt(hq, args, text, left, deps)) return;
  }
  opened.store.appendEvent("session.owner-prompt-lost", {
    session: opened.id,
    role: "engineer",
    card,
    uid,
  });
}

/**
 * What a prompt of a team lead, or of the EM with the operator off, shows: every pending
 * message in the form `devd inbox` lists them, acked none. The EM with the operator on gets
 * one count line instead: its reports wait for its next turn.
 */
function showPending(
  pending: readonly MessageRow[],
  operatorOn: boolean,
  deps: CliDeps,
  text: (rows: readonly MessageRow[]) => string,
): void {
  if (deps.env.DEVD_ROLE === "em" && operatorOn) countLine(pending, deps);
  else if (pending.length > 0) deps.out(text(pending));
}

/** The one line the EM's prompt hook prints with the operator on: how many messages wait. */
function countLine(pending: readonly MessageRow[], deps: CliDeps): void {
  if (pending.length > 0) deps.out(`devd: ${pending.length} pending messages; run devd inbox\n`);
}

/** What the prompt of a team lead or the EM shows: its pending mail, and for the EM a changed guidance. */
function showLeadMail(
  store: Store,
  row: SessionRow,
  caller: Parameters<typeof readerOf>[1],
  deps: CliDeps,
): void {
  if (row.role !== "tl" && row.role !== "em") return;
  const { messages, due } = promptMail(store, row, caller.owned, deps);
  showPending(messages, store.operatorOn, deps, (rows) =>
    listing([...rows], false, readerOf(store, caller, deps)),
  );
  store.recordTlWake(row.session_id, due, crypto.randomUUID(), messages.length);
  if (row.role === "em")
    deps.out(guidanceFor(store, devdHome(deps.env), row.session_id, false).print);
}

/** Records prompt state and explicit owner input. Pending messages stay in the inbox. */
export async function promptHook(deps: CliDeps): Promise<void> {
  const worker = deps.env[HQ_STATE_VAR] ?? "";
  if (worker !== "") return answerWorker(worker, deps);
  const hq = hqCallOf(deps);
  if (hq !== null) return promptHookViaHq(hq, deps);
  if ((deps.env.DEVD_SESSION_ID ?? "") === "" && (deps.env.DEVD_HQ_KEY ?? "") === "")
    return ownerBanner(deps);
  const opened = openStore(deps);
  if (opened === null) return;
  const { store, id } = opened;
  try {
    const raw = await deps.readStdin();
    const caller = callerOf(deps.env, store);
    if (caller.ok && !store.acceptPrompt(id)) return blockPrompt(deps);
    const row = caller.ok ? store.getSession(id) : null;
    if (caller.ok && row !== null) showLeadMail(store, row, caller.value, deps);
    recordOwnerPrompt(opened, raw, deps);
  } finally {
    store.close();
  }
}

/**
 * The owner's prompt (a session with no devd identity) starts with the count of open
 * requests; nothing prints when there is none.
 */
function ownerBanner(deps: CliDeps): void {
  const home = devdHome(deps.env);
  const config = loadConfig(join(home, "config.json"));
  const path = (config.ok ? config.value.db_path : undefined) ?? join(home, "devd.db");
  const opened = Store.openAt(path, config.ok ? config.value : undefined, deps.clock);
  if (!opened.ok) return;
  try {
    const n = opened.value.openOwnerMessages(deps.clock.now() - OWNER_RECENT_MS).length;
    if (n > 0) deps.out(`${n} open requests; run devd owner\n`);
  } finally {
    opened.value.close();
  }
}

/** Reports prompt state to HQ and records explicit owner input without inbox delivery. */
async function promptHookViaHq(hq: HqCall, deps: CliDeps): Promise<void> {
  const raw = await deps.readStdin();
  const reply = await checkHq(hq, "UserPromptSubmit", refusalsTo(deps));
  if (reply?.stopping === true) return blockPrompt(deps);
  const role = deps.env.DEVD_ROLE;
  if (reply !== null && (role === "tl" || role === "em")) {
    showPending(reply.messages, reply.operator === true, deps, (rows) => listing([...rows], false));
    const due = reply.due ?? [];
    await wakeOnHq(hq, wakeOp(due, reply.messages.length, crypto.randomUUID()), refusalsTo(deps));
  }
  const opened = openStore(deps);
  if (opened === null) return;
  try {
    const engineerText = recordOwnerPrompt(opened, raw, deps);
    if (engineerText !== null) await sendEngineerPrompt(hq, engineerText, opened, deps);
  } finally {
    opened.store.close();
  }
}
