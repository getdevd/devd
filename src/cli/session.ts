import { join } from "node:path";
import { z } from "zod";
import { describeConfigError, devdHome, loadConfig } from "../core/config.ts";
import { cardRef } from "../core/ids.ts";
import { JsonlFileLogger } from "../core/log.ts";
import { err, ok, type Result } from "../core/result.ts";
import { describeStoreError, type SessionRow, Store } from "../core/store.ts";
import { workerClient } from "../remote/worker.ts";
import { findSession, runnerOf } from "../sessions/lifecycle.ts";
import { sessionAddress } from "../sessions/ref.ts";
import { checkRehome } from "../sessions/relocate.ts";
import { displayRole } from "../sessions/target.ts";
import { mainCheckout } from "../sessions/worktree.ts";
import { parseCommand } from "./args.ts";
import { type CliDeps, EXIT_FAIL, EXIT_OK, EXIT_USAGE } from "./deps.ts";
import { storeHooksOf } from "./ledger-of.ts";
import { clearInputOfRow } from "./pane-typing.ts";
import { openSessionDeps } from "./sessions.ts";
import { machineDeps } from "./spawn.ts";

const CLEAR_USAGE = `usage: devd session clear-input <session>

  <session>  a session name (eng:A-1), address (hq/eng:A-1) or session id

Clears the draft in another session's input box. It sends keys only when the pane shows an
idle input box. It refuses, and sends nothing, for a busy session, a prompt or dialog, no box
or unknown text, and for the caller's own session. An empty box prints "already empty". It
reads the pane up to 3 times, 200 ms apart, and exits 1 with "draft remains" when the draft
is still there. It records an event with the draft length, not its text.
`;

const SHOW_USAGE = "usage: devd session show <session>\n";

const USAGE = `usage: devd session rehome <session> --machine <m>

  <session>      a session name (eng:A-1), address (hq/eng:A-1) or session id
  --machine <m>  the machine whose card worktree holds the session's work

Points a gone Engineer session's row at <m> and tells the worker on <m> about the session, so
"devd resume" finds it there. It reads the card worktree on <m> and on the
recorded machine, and runs no git write. It changes the row, and tells the worker, only when <m> holds the
session's branch and the recorded machine holds no commit ahead of its default branch. It
refuses, and changes nothing, when both hold commits (it prints both heads), when the
recorded machine holds commits and <m> none, or when a machine, a ref or a git read fails.
It deletes no worktree. Exits 1 on a refusal.
`;

/**
 * Checks the rehome, then tells the worker on `machine` about the session, so a failure of
 * either leaves the row as it was. Returns the worktree path on `machine`.
 */
async function checkAndAdopt(
  deps: Parameters<typeof checkRehome>[0],
  row: SessionRow,
  machine: string,
): Promise<Result<string, string>> {
  const checked = await checkRehome(deps, row, machine);
  if (!checked.ok) return checked;
  const cwd = checked.value;
  const adopted = await workerClient(deps.transport).adopt?.(machine, {
    session_id: row.session_id,
    name: row.name,
    card: cardRef(row.card_id),
    project: row.project ?? row.repo_key ?? "",
    ...(row.repo_key === undefined ? {} : { repo_key: row.repo_key }),
    handle: row.handle,
    cwd,
    clone_root: mainCheckoutRoot(cwd),
    ...(row.extra_tools === undefined ? {} : { extra_tools: [...row.extra_tools] }),
    ...(row.launch_model === undefined ? {} : { model: row.launch_model }),
    ...(row.verifier === true ? { verifier: true } : {}),
    ...(row.tester === true ? { tester: true } : {}),
    started_at: row.started_at,
  });
  const why =
    adopted === undefined
      ? "the worker client cannot record a session"
      : !adopted.ok
        ? adopted.error.detail
        : adopted.value.result === "failed"
          ? adopted.value.reason
          : null;
  return why === null
    ? ok(cwd)
    : err(`${machine} did not record the session: ${why}; nothing was changed`);
}

/** `devd session rehome <session> --machine <m>`. */
async function rehome(args: readonly string[], deps: CliDeps): Promise<number> {
  const parsed = parseCommand(
    args,
    { machine: { type: "string" } },
    z.strictObject({ machine: z.string().min(1) }),
    z.tuple([z.string().min(1)]),
  );
  if (!parsed.ok) {
    deps.err(`devd session rehome: ${parsed.error}\n${USAGE}`);
    return EXIT_USAGE;
  }
  const home = devdHome(deps.env);
  const config = loadConfig(join(home, "config.json"));
  if (!config.ok) {
    deps.err(`${describeConfigError(config.error)}\n`);
    return EXIT_USAGE;
  }
  const store = Store.openIn(home, config.value, deps.clock, storeHooksOf(deps));
  if (!store.ok) {
    deps.err(`devd session rehome: ${describeStoreError(store.error)}\n`);
    return EXIT_USAGE;
  }
  try {
    const logger = new JsonlFileLogger(config.value.log_path ?? join(home, "devd.log"), deps.clock);
    const { transport } = machineDeps(config.value, { store: store.value, logger, home, deps });
    const key = parsed.value.positionals[0];
    const machine = parsed.value.flags.machine;
    const row = findSession(store.value, key);
    if (row === null) {
      deps.err(`devd session rehome: no session ${key}\n`);
      return EXIT_FAIL;
    }
    if (
      row.card_id !== null &&
      store.value.getWorktree(row.card_id, row.machine)?.retained === true
    ) {
      deps.err("devd session rehome: an inherited worktree must stay on its owning machine\n");
      return EXIT_FAIL;
    }
    if (row.card_id !== null && store.value.cardRepos(row.card_id).length > 1) {
      deps.err("devd session rehome: a card of several repositories must stay on its machine\n");
      return EXIT_FAIL;
    }
    if (transport === undefined) {
      deps.err("devd session rehome: no machines are configured\n");
      return EXIT_FAIL;
    }
    const git = deps.git({ clock: deps.clock, logger, env: {} });
    const checked = await checkAndAdopt(
      { machines: config.value.machines, transport, git },
      row,
      machine,
    );
    if (!checked.ok) {
      deps.err(`devd session rehome: ${checked.error}\n`);
      return EXIT_FAIL;
    }
    const moved = store.value.rehomeSession(row.session_id, {
      machine,
      handle: row.handle,
      cwd: checked.value,
      ...(row.repo_key === undefined ? {} : { clone_root: mainCheckoutRoot(checked.value) }),
    });
    if (!moved) {
      deps.err(`devd session rehome: ${sessionAddress(row)} changed; nothing was changed\n`);
      return EXIT_FAIL;
    }
    deps.out(`${row.name} is now on ${machine} at ${checked.value}\n`);
    return EXIT_OK;
  } finally {
    store.value.close();
  }
}

/** `devd session clear-input <session>`. */
async function clearInput(args: readonly string[], deps: CliDeps): Promise<number> {
  const parsed = parseCommand(args, {}, z.strictObject({}), z.tuple([z.string().min(1)]));
  if (!parsed.ok) {
    deps.err(`devd session clear-input: ${parsed.error}\n${CLEAR_USAGE}`);
    return EXIT_USAGE;
  }
  const opened = openSessionDeps(deps, "session clear-input");
  if (!opened.ok) {
    deps.err(`${opened.error}\n`);
    return EXIT_USAGE;
  }
  const { store } = opened.value;
  try {
    const key = parsed.value.positionals[0];
    const row = findSession(store, key);
    if (row === null) {
      deps.err(`devd session clear-input: no session ${key}\n`);
      return EXIT_FAIL;
    }
    if ((deps.env.DEVD_SESSION_ID ?? "") === row.session_id) {
      deps.err("devd session clear-input: refused: this is the caller's own session\n");
      return EXIT_FAIL;
    }
    const res = await clearInputOfRow(deps, runnerOf(row, opened.value), row);
    if ("empty" in res) {
      deps.out(`${row.name}: input already empty\n`);
      return EXIT_OK;
    }
    if ("refused" in res) {
      deps.err(`devd session clear-input: refused: ${res.refused}\n`);
      return EXIT_FAIL;
    }
    if ("failed" in res) {
      deps.err(`devd session clear-input: ${res.failed}\n`);
      return EXIT_FAIL;
    }
    store.appendEvent("session.input-cleared", {
      session: row.session_id,
      name: row.name,
      length: res.cleared,
    });
    deps.out(`${row.name}: input cleared (${res.cleared} characters)\n`);
    return EXIT_OK;
  } finally {
    store.close();
  }
}

/** `devd session show <session>`: one row of the store, with its real role. */
async function show(args: readonly string[], deps: CliDeps): Promise<number> {
  const parsed = parseCommand(args, {}, z.strictObject({}), z.tuple([z.string().min(1)]));
  if (!parsed.ok) {
    deps.err(`devd session show: ${parsed.error}\n${SHOW_USAGE}`);
    return EXIT_USAGE;
  }
  const opened = openSessionDeps(deps, "session show");
  if (!opened.ok) {
    deps.err(`${opened.error}\n`);
    return EXIT_USAGE;
  }
  try {
    const key = parsed.value.positionals[0];
    const row = findSession(opened.value.store, key);
    if (row === null) {
      deps.err(`devd session show: no session ${key}\n`);
      return EXIT_FAIL;
    }
    const fields = {
      session_id: row.session_id,
      name: row.name,
      role: displayRole(row),
      state: row.status,
      card_id: row.card_id,
      machine: row.machine,
      started_at: row.started_at,
      resumed_at: row.resumed_at,
      exit_reason: row.exit_reason,
    };
    deps.out(
      `${Object.entries(fields)
        .map(([k, v]) => `${k}: ${v ?? "-"}`)
        .join("\n")}\n`,
    );
    return EXIT_OK;
  } finally {
    opened.value.store.close();
  }
}

/** `devd session <subcommand>`. */
export async function sessionCommand(args: readonly string[], deps: CliDeps): Promise<number> {
  const [sub, ...rest] = args;
  if (sub === "rehome") return rehome(rest, deps);
  if (sub === "show") return show(rest, deps);
  if (sub === "clear-input") return clearInput(rest, deps);
  deps.err(
    `devd session: unknown subcommand ${sub === undefined ? "(none)" : `"${sub}"`}\n${CLEAR_USAGE}${USAGE}`,
  );
  return EXIT_USAGE;
}

function mainCheckoutRoot(path: string): string {
  const root = mainCheckout(path);
  if (!root.ok) throw new Error(root.error);
  return root.value;
}
