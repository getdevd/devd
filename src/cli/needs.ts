import { join, resolve } from "node:path";
import type { ParseArgsOptionsConfig } from "node:util";
import { z } from "zod";
import {
  claudeModelOf,
  describeConfigError,
  devdHome,
  launchLimits,
  loadConfig,
} from "../core/config.ts";
import { JsonlFileLogger } from "../core/log.ts";
import {
  credentialVarsOf,
  ensureNeed,
  type NeedLedger,
  repoKeyOf,
  repoLevelRefusal,
  shellRunner,
  waitNeed,
} from "../core/needs.ts";
import { describeStoreError, type NeedRow, Store } from "../core/store.ts";
import { LATEST_MODEL } from "../gates/review/reviewer.ts";
import { describeSessionError } from "../sessions/runner.ts";
import { parseCommand } from "./args.ts";
import { type CliDeps, EXIT_FAIL, EXIT_OK, EXIT_USAGE } from "./deps.ts";
import { askCommand } from "./messages.ts";
import { needsOf } from "./needs-ledger.ts";

const SUBCOMMANDS = ["add", "list", "install", "wait", "exec"];

const USAGE = `usage: devd needs <subcommand> [--repo <key>]

subcommands:
  add <name> --level repo --install "<command>" --check "<command>" [--card <id>]
                       store a repo recipe; --check exits 0 when the need is met
  add <name> --level machine --machines all|<a,b> --install "<command>" [--check "<command>"] [--sudo]
                       store a VM need; --check defaults to command -v <name>; a --sudo need
                       is not installed by devd: one ask names it and the machines that lack it
  list                 the repo's recipes and their status
  install <name>       run the recipe in the background; the status is installing, then ready or missing
  wait <name>          return when the status is ready or missing (exit 0 ready, 1 missing)
`;

const OPTIONS: ParseArgsOptionsConfig = {
  repo: { type: "string" },
  level: { type: "string" },
  install: { type: "string" },
  check: { type: "string" },
  machines: { type: "string" },
  sudo: { type: "boolean" },
  card: { type: "string" },
  cwd: { type: "string" },
};

const Flags = z.strictObject({
  repo: z.string().min(1).optional(),
  level: z.enum(["card", "repo", "machine"]).optional(),
  install: z.string().trim().min(1).optional(),
  check: z.string().trim().min(1).optional(),
  machines: z
    .string()
    .trim()
    .regex(/^(?:all|[^\s,]+(?:,[^\s,]+)*)$/, "machines is all, or a comma list of aliases")
    .optional(),
  sudo: z.boolean().optional(),
  card: z.string().min(1).optional(),
  cwd: z.string().min(1).optional(),
});

/** Starts `devd needs exec` outside this process; the error text, or null. */
async function detach(deps: CliDeps, argv: readonly string[]): Promise<string | null> {
  const home = devdHome(deps.env);
  const config = loadConfig(join(home, "config.json"));
  if (!config.ok) return describeConfigError(config.error);
  const cfg = config.value;
  const logger = new JsonlFileLogger(cfg.log_path ?? join(home, "devd.log"), deps.clock);
  const runner = deps.runner({
    clock: deps.clock,
    logger,
    lockDir: join(home, "locks"),
    model: claudeModelOf(cfg) ?? LATEST_MODEL,
    limits: (r) => launchLimits(cfg, r),
    env: deps.env,
    traceDir: join(home, "once-trace"),
  });
  const res = await runner.detach(argv);
  return res.ok ? null : describeSessionError(res.error);
}

type Run = {
  readonly deps: CliDeps;
  readonly store: Store;
  readonly ledger: NeedLedger;
  readonly flags: z.infer<typeof Flags>;
  readonly name: string;
  readonly repo: string;
  readonly cwd: string;
};

/** The machines a machine need names, or the configured ones for `all`; null when unknown. */
function machinesOf(r: Run, machines: string): string[] | null {
  if (machines !== "all") return machines.split(",");
  const configured = loadConfig(join(devdHome(r.deps.env), "config.json"));
  const names = configured.ok ? Object.keys(configured.value.machines ?? {}) : [];
  return names.length === 0 ? null : names;
}

/** Stores a machine need. A `--sudo` need sends one ask that names it and the machines that lack it. */
async function addMachine(r: Run): Promise<number> {
  const { deps, flags } = r;
  if (flags.install === undefined || flags.machines === undefined) {
    deps.err(`devd needs: add --level machine needs --machines and --install\n${USAGE}`);
    return EXIT_USAGE;
  }
  const sudo = flags.sudo === true;
  const check = flags.check ?? `command -v ${r.name}`;
  await r.ledger.addMachine(r.name, flags.install, check, flags.machines, sudo);
  deps.out(`stored ${r.name} for machines ${flags.machines}\n`);
  if (!sudo) return EXIT_OK;
  // A new recipe voids every result, so each machine it applies to lacks it now.
  const lacking = machinesOf(r, flags.machines)?.join(", ") ?? "all machines";
  const asked = await askCommand(
    [
      "tl",
      `The machine need ${r.name} needs sudo, so devd does not install it. These machines lack it: ${lacking}. A human must run: ${flags.install}`,
    ],
    deps,
  );
  if (asked !== EXIT_OK) deps.err(`devd needs: the ask to the TL failed (exit ${asked})\n`);
  return asked;
}

async function add(r: Run): Promise<number> {
  const { deps, flags } = r;
  if (flags.level === "machine") return addMachine(r);
  if (flags.level === "card") {
    deps.out("a card-level need is not recorded; install it in the worktree\n");
    return EXIT_OK;
  }
  if (flags.level !== "repo" || flags.install === undefined || flags.check === undefined) {
    deps.err(`devd needs: add needs --level repo, --install and --check\n${USAGE}`);
    return EXIT_USAGE;
  }
  const card = flags.card ?? deps.env.DEVD_CARD;
  const text = card === undefined ? undefined : r.store.latestCardText(card);
  const credentials = credentialVarsOf(`${text?.title ?? ""}\n${text?.description ?? ""}`);
  const refused = repoLevelRefusal(flags.install, credentials);
  if (refused !== null) {
    deps.err(`devd needs: refused: ${refused}\n`);
    return EXIT_FAIL;
  }
  await r.ledger.add(r.repo, r.name, flags.install, flags.check);
  deps.out(`stored ${r.name} for ${r.repo}\n`);
  return EXIT_OK;
}

async function install(r: Run): Promise<number> {
  await r.ledger.setStatus(r.repo, r.name, "installing");
  const failed = await detach(r.deps, ["needs", "exec", r.name, "--repo", r.repo, "--cwd", r.cwd]);
  if (failed === null) {
    r.deps.out(`installing ${r.name}\n`);
    return EXIT_OK;
  }
  await r.ledger.setStatus(r.repo, r.name, "missing");
  r.deps.err(`devd needs: ${failed}\n`);
  return EXIT_FAIL;
}

async function wait(r: Run): Promise<number> {
  const status = await waitNeed(r.ledger, r.repo, r.name, r.deps.clock);
  r.deps.out(`${r.name} ${status}\n`);
  return status === "ready" ? EXIT_OK : EXIT_FAIL;
}

/** The detached process of `needs install`: runs the recipe and leaves the status. */
async function exec(r: Run, need: NeedRow, logPath: string): Promise<number> {
  const logger = new JsonlFileLogger(logPath, r.deps.clock);
  const res = await ensureNeed(
    need,
    shellRunner(r.cwd, { clock: r.deps.clock, logger }),
    async (s) => {
      await r.ledger.setStatus(r.repo, r.name, s);
    },
  );
  return res.status === "ready" ? EXIT_OK : EXIT_FAIL;
}

async function list(r: Run): Promise<number> {
  const rows = await r.ledger.list(r.repo);
  const lines = rows.map((n) => `${n.name}  ${n.status}`);
  r.deps.out(rows.length === 0 ? "no needs\n" : `${lines.join("\n")}\n`);
  return EXIT_OK;
}

/** `devd needs add|list|install|wait`: the repo recipes that verify, pmv and setup run. */
export async function needsCommand(args: readonly string[], deps: CliDeps): Promise<number> {
  const [sub, ...rest] = args;
  if (sub === undefined || !SUBCOMMANDS.includes(sub)) {
    deps.err(USAGE);
    return EXIT_USAGE;
  }
  const positionals = sub === "list" ? z.tuple([]) : z.tuple([z.string().min(1)]);
  const parsed = parseCommand(rest, OPTIONS, Flags, positionals);
  if (!parsed.ok) {
    deps.err(`devd needs: ${parsed.error}\n${USAGE}`);
    return EXIT_USAGE;
  }
  const home = devdHome(deps.env);
  const config = loadConfig(join(home, "config.json"));
  if (!config.ok) {
    deps.err(`${describeConfigError(config.error)}\n`);
    return EXIT_USAGE;
  }
  const opened = Store.openIn(home, config.value, deps.clock);
  if (!opened.ok) {
    deps.err(`devd needs: ${describeStoreError(opened.error)}\n`);
    return EXIT_USAGE;
  }
  return runSub(sub, parsed.value, deps, {
    store: opened.value,
    logPath: config.value.log_path ?? join(home, "devd.log"),
  });
}

async function runSub(
  sub: string,
  parsed: { flags: z.infer<typeof Flags>; positionals: readonly string[] },
  deps: CliDeps,
  open: { store: Store; logPath: string },
): Promise<number> {
  const opened = { value: open.store };
  const { flags } = parsed;
  const cwd = flags.cwd === undefined ? deps.cwd : resolve(deps.cwd, flags.cwd);
  const run: Run = {
    deps,
    store: opened.value,
    ledger: needsOf(deps, opened.value),
    flags,
    name: parsed.positionals[0] ?? "",
    repo: flags.repo ?? repoKeyOf(cwd),
    cwd,
  };
  try {
    if (sub === "add") return await add(run);
    if (sub === "list") return await list(run);
    const need = (await run.ledger.list(run.repo)).find((n) => n.name === run.name);
    if (need === undefined) {
      deps.err(`devd needs: no need ${run.name} for ${run.repo}\n`);
      return EXIT_FAIL;
    }
    if (sub === "wait") return await wait(run);
    if (sub === "install") return await install(run);
    return await exec(run, need, open.logPath);
  } finally {
    opened.value.close();
  }
}
