import { isAbsolute, join } from "node:path";
import { z } from "zod";
import {
  type Config,
  describeConfigError,
  devdHome,
  HQ_MACHINE,
  loadConfig,
} from "../core/config.ts";
import { CardId, cardRefSafe } from "../core/ids.ts";
import { JsonlFileLogger } from "../core/log.ts";
import { selectRepository } from "../core/repositories.ts";
import { err, ok } from "../core/result.ts";
import { describeStoreError, type SessionRow, Store } from "../core/store.ts";
import { callerOf } from "../messages/address.ts";
import type { Transport } from "../remote/transport.ts";
import {
  type CodexPublishRequest,
  CodexVerifyInput,
  codexBundleCall,
  codexVerificationCall,
  publishCodexCall,
  reviewCodexCall,
  verifyCodexCall,
} from "../remote/worker.ts";
import { MAX_BUNDLE_BYTES } from "../sessions/codex/handoff.ts";
import { codexShippingDefault, openCodexShipCheckout } from "../sessions/codex/staging.ts";
import { usesCodexSession } from "../sessions/ref.ts";
import { hashSessionSecret, SESSION_SECRET_VARIABLE } from "../sessions/secret.ts";
import { worktreeBranch } from "../sessions/worktree.ts";
import type { ShipDeps } from "../ship/ship.ts";
import { ReviewOperation, ShipOperation } from "./codex-engineer-gate.ts";
import { type CliDeps, EXIT_FAIL, EXIT_OK, EXIT_RETRY } from "./deps.ts";
import { shipCommand } from "./ship.ts";
import { cliTransport } from "./spawn.ts";

const Request = z.tuple([
  CardId,
  z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/),
  z.string().optional(),
]);
function fail(deps: CliDeps, reason: string): number {
  deps.err(`devd Codex handoff: ${reason}\n`);
  return EXIT_FAIL;
}

/** The session-authenticated coordinator call. The request provides no machine or checkout path. */
export async function codexPublishCommand(args: readonly string[], deps: CliDeps): Promise<number> {
  const input = Request.safeParse(args);
  if (!input.success) return fail(deps, "expected card and commit");
  const [card, commit, operationArg] = input.data;
  const home = devdHome(deps.env);
  const config = loadConfig(join(home, "config.json"));
  if (!config.ok) return fail(deps, describeConfigError(config.error));
  const opened = Store.openReadOnly(config.value.db_path ?? join(home, "devd.db"), deps.clock);
  if (!opened.ok) return fail(deps, describeStoreError(opened.error));
  try {
    return await dispatchCodexHandoff(
      opened.value,
      config.value,
      home,
      card,
      commit,
      operationArg,
      deps,
    );
  } catch (cause) {
    return fail(deps, String(cause));
  } finally {
    opened.value.close();
  }
}

async function dispatchCodexHandoff(
  store: Store,
  config: Config,
  home: string,
  card: CardId,
  commit: string,
  operationArg: string | undefined,
  deps: CliDeps,
): Promise<number> {
  const caller = callerOf(deps.env, store);
  if (!caller.ok || caller.value.kind !== "session")
    return fail(deps, "an authenticated Engineer session is required");
  const row = store.newestEngineerSession(card, true);
  if (
    row?.session_id !== caller.value.from ||
    !usesCodexSession(row) ||
    row.status !== "running" ||
    row.machine === HQ_MACHINE
  )
    return fail(deps, "publication is only for the active Codex Engineer on its own card");
  const secret = deps.env[SESSION_SECRET_VARIABLE];
  if (secret === undefined || secret === "")
    return fail(deps, "the assignment has no current attempt");
  const attemptHash = hashSessionSecret(secret);
  const logger = new JsonlFileLogger(config.log_path ?? join(home, "devd.log"), deps.clock);
  const transport = cliTransport({ logger, home, deps });
  const request = {
    session_id: row.session_id,
    attempt_hash: attemptHash,
    commit,
  };
  const operation: unknown = operationArg === undefined ? undefined : JSON.parse(operationArg);
  const shipping = ShipOperation.safeParse(operation);
  if (shipping.success) {
    const assigned = assignedShippingRepo(config, store, row, card);
    if (!assigned.ok) return fail(deps, assigned.error);
    return await shipPublishedCodex(
      transport,
      row,
      request,
      assigned.value.card,
      assigned.value.path,
      shipping.data.ship,
      deps,
      logger,
    );
  }
  return await sendCodexWorkerRequest(transport, row.machine, request, operation, secret, deps);
}

function assignedShippingRepo(config: Config, store: Store, row: SessionRow, card: CardId) {
  const assigned = cardRefSafe(card);
  if (!assigned.success || row.project === null || store.cardRepos(card).length > 1)
    return err("shipping requires a single configured repository for the assignment");
  const repo = selectRepository(config, row.project, row.repo_key ?? undefined);
  if (!repo.ok) return repo;
  if (!isAbsolute(repo.value.path))
    return err("shipping requires a local checkout on the coordinator");
  return ok({ card: assigned.data, path: repo.value.path });
}

async function sendCodexWorkerRequest(
  transport: Transport,
  machine: string,
  request: CodexPublishRequest,
  operation: unknown,
  secret: string,
  deps: CliDeps,
): Promise<number> {
  const { commit } = request;
  if (operation !== undefined) {
    const review = ReviewOperation.safeParse(operation);
    const result = review.success
      ? await reviewCodexCall(transport, machine, {
          ...request,
          review: review.data.review,
          secret,
        })
      : await verifyCodexCall(transport, machine, {
          ...request,
          verify: CodexVerifyInput.parse(operation),
          secret,
        });
    if (!result.ok) return fail(deps, result.error.detail);
    if (result.value.result === "failed") return fail(deps, result.value.reason);
    if (result.value.result === "rebase-needed") {
      if (result.value.plan.head !== commit)
        return fail(deps, "worker returned a plan for a different commit");
      deps.out(`${JSON.stringify(result.value.plan)}\n`);
      return EXIT_RETRY;
    }
    deps.out(result.value.stdout);
    deps.err(result.value.stderr);
    return result.value.code;
  }
  const result = await publishCodexCall(transport, machine, request);
  if (!result.ok) return fail(deps, result.error.detail);
  if (result.value.result === "failed") return fail(deps, result.value.reason);
  return result.value.commit === commit
    ? EXIT_OK
    : fail(deps, "worker returned a different commit");
}

async function shipPublishedCodex(
  transport: Transport,
  row: SessionRow,
  request: CodexPublishRequest,
  card: string,
  repository: string,
  flags: ShipOperation["ship"],
  deps: CliDeps,
  logger: JsonlFileLogger,
): Promise<number> {
  const published = await publishCodexCall(transport, row.machine, request);
  if (!published.ok) return fail(deps, published.error.detail);
  if (published.value.result === "failed") return fail(deps, published.value.reason);
  if (published.value.commit !== request.commit)
    return fail(deps, "worker returned a different commit");
  const gitDeps = { clock: deps.clock, logger };
  const defaultBranch = await codexShippingDefault(repository, gitDeps, deps.env, deps.git);
  if (!defaultBranch.ok) return fail(deps, defaultBranch.error);
  const transferred = await codexBundleCall(transport, row.machine, {
    ...request,
    default_branch: defaultBranch.value,
  });
  if (!transferred.ok) return fail(deps, transferred.error.detail);
  const reply = transferred.value;
  if (reply.result === "failed") return fail(deps, reply.reason);
  if (reply.branch !== worktreeBranch(card))
    return fail(deps, "worker returned a different branch");
  const bundle = Buffer.from(reply.bundle, "base64");
  if (
    bundle.length === 0 ||
    bundle.length > MAX_BUNDLE_BYTES ||
    bundle.toString("base64") !== reply.bundle
  )
    return fail(deps, "worker returned an invalid bundle");
  const checkout = await openCodexShipCheckout(
    repository,
    { branch: reply.branch, head: reply.base },
    request.commit,
    bundle,
    gitDeps,
    deps.env,
    defaultBranch.value,
  );
  if (!checkout.ok) return fail(deps, checkout.error);
  try {
    const verification: NonNullable<ShipDeps["verification"]> = async (key, timeoutMs) => {
      if (key.card !== CardId.parse(card) || key.repoKey !== "" || timeoutMs < 1)
        return err("shipping verification requested outside the active assignment or deadline");
      const found = await codexVerificationCall(
        transport,
        row.machine,
        {
          ...request,
          base: key.base,
          tree: key.tree,
          stage: key.stage,
        },
        timeoutMs,
      );
      if (!found.ok) return err(found.error.detail);
      return found.value.result === "failed" ? err(found.value.reason) : ok(found.value.row);
    };
    return await shipCommand(
      [
        card,
        ...(flags.follow ? ["--follow"] : []),
        ...(flags.timeout === undefined ? [] : ["--timeout", String(flags.timeout)]),
      ],
      { ...deps, cwd: checkout.value.cwd },
      { verification, repositoryLock: checkout.value.commonDir },
    );
  } finally {
    await checkout.value.cleanup();
  }
}
