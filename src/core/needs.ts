import { basename } from "node:path";
import type { Clock } from "./clock.ts";
import type { Logger } from "./log.ts";
import type { Result } from "./result.ts";
import { type RunDeps, type RunError, type RunOutput, type RunRequest, run } from "./run.ts";
import { type NeedRow, needAppliesTo, type Store } from "./store.ts";

/** An install runs at most this many times before the need stays `missing`. */
const MAX_INSTALLS = 2;

const CMD_TIMEOUT_MS = 30 * 60_000;

/** The command words that change a VM, not a worktree. */
const MACHINE_COMMANDS: ReadonlySet<string> = new Set([
  "sudo",
  "apt",
  "apt-get",
  "dnf",
  "yum",
  "brew",
]);

/** Variable names in a card text that look like credentials, for example `STRIPE_API_KEY`. */
export function credentialVarsOf(text: string): string[] {
  const found = text.match(
    /\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*_(?:KEY|TOKEN|SECRET|PASSWORD|CREDENTIALS?)\b/g,
  );
  return [...new Set(found ?? [])];
}

/**
 * Why an install command is machine level, or null when a worktree install may run it. A
 * command is machine level when one of its words starts a command with `sudo` or a system
 * package manager, or when it reads a credential variable.
 */
function machineReason(install: string, credentials: readonly string[]): string | null {
  const words = install.split(/[\s;&|()]+/).filter((w) => w !== "");
  const system = words.find((w) => MACHINE_COMMANDS.has(w.replace(/^.*\//, "")));
  if (system !== undefined) return `it uses ${system}`;
  const read = credentials.find((v) =>
    new RegExp(`(?:^|[^A-Za-z0-9_])\\$?\\{?${v}(?![A-Za-z0-9_])`).test(install),
  );
  return read === undefined ? null : `it reads the credential variable ${read}`;
}

/** The refusal text of a machine-level install at level repo, or null. */
export function repoLevelRefusal(install: string, credentials: readonly string[]): string | null {
  const why = machineReason(install, credentials);
  return why === null
    ? null
    : `the install is machine level (${why}); a change to a VM belongs to the machine needs, not to --level repo`;
}

/**
 * The key a repo's recipes have: the folder name of the repo. A card worktree lives in
 * `<repo>/.devd/worktrees/<card>`, so its key is the folder above `.devd`.
 */
export function repoKeyOf(dir: string): string {
  const layout = /^(.*)\/\.devd\/worktrees\/[^/]+(?:\/.*)?$/.exec(dir);
  return basename(layout?.[1] ?? dir);
}

/** What `ensureNeed` runs: a shell command in the worktree, true when it exits 0. */
export type NeedRunner = (command: string) => Promise<boolean>;

/** The runner of shell commands in `cwd`, through `run`. */
export function shellRunner(
  cwd: string,
  deps: {
    readonly clock: Clock;
    readonly logger: Logger;
    readonly exec?:
      | ((req: RunRequest, deps: RunDeps) => Promise<Result<RunOutput, RunError>>)
      | undefined;
  },
  timeoutMs = CMD_TIMEOUT_MS,
): NeedRunner {
  return async (command) => {
    const res = await (deps.exec ?? run)(
      {
        cmd: "sh",
        args: ["-c", command],
        cwd,
        purpose: "needs: a recipe command",
        timeoutMs,
      },
      deps,
    );
    return res.ok && !res.value.timedOut && res.value.exitCode === 0;
  };
}

/** The result of one need: `ready` or `missing`, and how many times its install ran. */
export type EnsureResult = { readonly status: "ready" | "missing"; readonly installs: number };

/**
 * Runs the check, the install when the check fails, and the check again. An install runs at
 * most `MAX_INSTALLS` times; a check that still fails leaves the status `missing`. `report`
 * gets each status change.
 */
export async function ensureNeed(
  recipe: Pick<NeedRow, "install" | "check_cmd">,
  runner: NeedRunner,
  report: (status: NeedRow["status"]) => void | Promise<void> = () => {},
): Promise<EnsureResult> {
  if (await runner(recipe.check_cmd)) {
    await report("ready");
    return { status: "ready", installs: 0 };
  }
  let installs = 0;
  while (installs < MAX_INSTALLS) {
    await report("installing");
    installs += 1;
    await runner(recipe.install);
    if (await runner(recipe.check_cmd)) {
      await report("ready");
      return { status: "ready", installs };
    }
  }
  await report("missing");
  return { status: "missing", installs };
}

/** Where recipes and statuses are kept: HQ's store on a worker, the local store on HQ. */
export type NeedLedger = {
  add(repo: string, name: string, install: string, check: string): Promise<void>;
  list(repo: string): Promise<NeedRow[]>;
  setStatus(repo: string, name: string, status: NeedRow["status"]): Promise<boolean>;
  /** Stores a machine-level need. */
  addMachine(
    name: string,
    install: string,
    check: string,
    machines: string,
    sudo: boolean,
  ): Promise<void>;
};

/** The ledger over a store. */
export function storeNeeds(store: Store): NeedLedger {
  return {
    add: async (repo, name, install, check) => store.addNeed(repo, name, install, check),
    list: async (repo) => store.listNeeds(repo),
    setStatus: async (repo, name, status) => store.setNeedStatus(repo, name, status),
    addMachine: async (name, install, check, machines, sudo) =>
      store.addMachineNeed(name, install, check, machines, sudo),
  };
}

/**
 * Ensures the named recipes of a repo, or all of them when `names` is unset. Returns the
 * name of the first need that stays missing, or null when every one is ready. The criterion
 * runs only after this returns null.
 */
export async function ensureNeeds(
  ledger: NeedLedger,
  repo: string,
  runner: NeedRunner,
  names?: readonly string[],
): Promise<string | null> {
  for (const need of await ledger.list(repo)) {
    if (names !== undefined && !names.includes(need.name)) continue;
    const res = await ensureNeed(need, runner, async (s) => {
      await ledger.setStatus(repo, need.name, s);
    });
    if (res.status === "missing") return need.name;
  }
  return null;
}

/** The text that names a blocked need. */
export function blockedText(name: string): string {
  return `blocked: the need ${name} is missing; its check still fails after the install`;
}

const WAIT_POLL_MS = 1000;

/** The longest `ensureNeed` can run: a check, then each install followed by a check. */
const INSTALL_BUDGET_MS = (1 + MAX_INSTALLS * 2) * CMD_TIMEOUT_MS;

/**
 * Waits until the need is `ready` or `missing`; returns that status, or null when it is
 * unknown. A need that is still `installing` after the install budget has lost its detached
 * process: the wait sets it `missing` and returns that.
 */
export async function waitNeed(
  ledger: NeedLedger,
  repo: string,
  name: string,
  clock: Clock,
): Promise<"ready" | "missing" | null> {
  const until = clock.now() + INSTALL_BUDGET_MS;
  for (;;) {
    const row = (await ledger.list(repo)).find((n) => n.name === name);
    if (row === undefined) return null;
    if (row.status !== "installing") return row.status;
    if (clock.now() >= until) {
      await ledger.setStatus(repo, name, "missing");
      return "missing";
    }
    await clock.sleep(WAIT_POLL_MS);
  }
}

/** The needs a card names on a `tools:` line of its text, for example `tools: pyright, ocr`. */
export function toolsOf(text: string): string[] {
  const line = /^tools:[ \t]*(.+)$/im.exec(text);
  return (line?.[1] ?? "")
    .split(",")
    .map((t) => t.trim())
    .filter((t) => t !== "");
}

/** What a worker needs to check one machine need: HQ sends it with the start request. */
export type MachineNeedSpec = {
  readonly name: string;
  readonly check: string;
  readonly install: string;
  readonly sudo: boolean;
};

/** The result of one machine check: whether the machine has the need. */
export type MachineCheckResult = { readonly name: string; readonly has: boolean };

/**
 * Runs each machine need's check once. A need that is missing and needs no sudo is installed
 * and checked again; a need with sudo is only reported. Runs on the worker at start.
 */
export async function runMachineNeeds(
  needs: readonly MachineNeedSpec[],
  runner: NeedRunner,
): Promise<MachineCheckResult[]> {
  const results: MachineCheckResult[] = [];
  for (const need of needs) {
    let has = await runner(need.check);
    if (!has && !need.sudo) {
      await runner(need.install);
      has = await runner(need.check);
    }
    results.push({ name: need.name, has });
  }
  return results;
}

/** The needs of the store that apply to `machine`, as a worker's start request holds them. */
export function machineNeedSpecs(store: Store, machine: string): MachineNeedSpec[] {
  return store
    .listMachineNeeds()
    .filter((n) => needAppliesTo(n, machine))
    .map((n) => ({ name: n.name, check: n.check_cmd, install: n.install, sudo: n.sudo }));
}

/**
 * Stores what `machine` reported. A sudo need that the machine lacks, and that it did not
 * already lack at the last check, goes to the EM in one message: a human must install it.
 */
export function recordMachineChecks(
  store: Store,
  machine: string,
  results: readonly MachineCheckResult[],
): void {
  const needs = store.listMachineNeeds();
  const before = store.machineChecks().filter((c) => c.machine === machine);
  const fresh: string[] = [];
  for (const r of results) {
    const was = before.find((c) => c.name === r.name);
    store.recordMachineCheck(machine, r.name, r.has);
    if (!r.has && needs.find((n) => n.name === r.name)?.sudo === true && was?.has !== false)
      fresh.push(r.name);
  }
  if (fresh.length === 0) return;
  store.addDevdMessage({
    kind: "machine-needs-sudo",
    type: "message",
    from: "tick",
    to: "em",
    text: `machine ${machine} lacks ${fresh.join(", ")}; it needs sudo, so a human must install it`,
  });
}
