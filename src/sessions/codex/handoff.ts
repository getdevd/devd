import { constants } from "node:fs";
import { open, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { devdTemp, pidOwner } from "../../core/devd-temp.ts";
import { err, ok, type Result } from "../../core/result.ts";
import type { RunDeps } from "../../core/run.ts";
import { exportPublishedCodexBranch, publishCodexStaging } from "./staging.ts";
import { readCodexStagingRecord } from "./staging-record.ts";

export const MAX_BUNDLE_BYTES = 64 * 1024 * 1024;
const ObjectId = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
export const CodexRebasePlan = z.strictObject({
  head: ObjectId,
  base: ObjectId,
  upstream: ObjectId,
});
export type CodexRebasePlan = z.infer<typeof CodexRebasePlan>;
const RebaseApproval = CodexRebasePlan.extend({ attempt: z.string().regex(/^[0-9a-f]{64}$/) });

/** The worker issues this from its own upstream read while holding the session lock. */
export async function approveCodexRebase(
  lockDir: string,
  sessionId: string,
  worktree: string,
  attempt: string,
  plan: CodexRebasePlan,
): Promise<Result<void, string>> {
  const staged = await readCodexStagingRecord(lockDir, sessionId, worktree);
  if (!staged.ok) return staged;
  if (staged.value === null) return err("private staging is missing");
  const path = join(lockDir, `codex-rebase-${sessionId}`);
  const temporary = `${path}.${crypto.randomUUID()}`;
  try {
    const previous = await publishedHead(
      join(lockDir, `codex-published-${sessionId}`),
      staged.value.head,
    );
    if (previous !== plan.head) return err("the published revision changed before rebase approval");
    await writeFile(temporary, JSON.stringify(RebaseApproval.parse({ ...plan, attempt })), {
      mode: 0o600,
      flag: "wx",
    });
    await rename(temporary, path);
    return ok(undefined);
  } catch (cause) {
    return err(`cannot approve Codex rebase: ${String(cause)}`);
  } finally {
    await rm(temporary, { force: true });
  }
}

async function approvedUpstream(
  lockDir: string,
  sessionId: string,
  attempt: string | undefined,
  previous: string,
): Promise<string | undefined> {
  if (attempt === undefined) return undefined;
  try {
    const value = RebaseApproval.parse(
      JSON.parse(await readFile(join(lockDir, `codex-rebase-${sessionId}`), "utf8")),
    );
    return value.attempt === attempt && value.head === previous ? value.upstream : undefined;
  } catch (cause) {
    if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") return undefined;
    throw cause;
  }
}

async function publishedHead(path: string, base: string): Promise<string> {
  try {
    const head = await readFile(path, "utf8");
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(head) || head.length !== base.length)
      throw new Error("invalid handoff checkpoint");
    return head;
  } catch (cause) {
    if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") return base;
    throw cause;
  }
}

/** An immutable in-memory snapshot of one expected artifact. */
async function readBundle(path: string): Promise<Result<Buffer, string>> {
  const source = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await source.stat();
    if (!info.isFile() || info.size === 0 || info.size > MAX_BUNDLE_BYTES)
      return err("handoff must be a nonempty regular Git bundle of at most 64 MiB");
    const bytes = Buffer.alloc(info.size);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await source.read(bytes, offset, bytes.length - offset, offset);
      if (bytesRead === 0) return err("handoff bundle changed while being read");
      offset += bytesRead;
    }
    return ok(bytes);
  } finally {
    await source.close();
  }
}

/** Called under the worker sessions lock after publication has validated the revision. */
export async function readPublishedCodexBundle(
  lockDir: string,
  sessionId: string,
  worktree: string,
  commit: string,
  defaultBranch: string,
  deps: RunDeps,
  env: NodeJS.ProcessEnv,
): Promise<Result<{ branch: string; base: string; bytes: Buffer }, string>> {
  const existing = await readCodexStagingRecord(lockDir, sessionId, worktree);
  if (!existing.ok) return existing;
  if (existing.value === null) return err("no private Git staging for this session");
  const { head, branch } = existing.value;
  let directory: string | undefined;
  try {
    if (
      commit === head ||
      (await publishedHead(join(lockDir, `codex-published-${sessionId}`), head)) !== commit
    )
      return err("the requested revision has not been published by this attempt");
    directory = devdTemp("codex-transfer", pidOwner(), { env });
    const path = join(directory, "branch.bundle");
    const base = await exportPublishedCodexBranch(
      worktree,
      branch,
      commit,
      defaultBranch,
      path,
      deps,
      env,
    );
    if (!base.ok) return base;
    const bundle = await readBundle(path);
    return bundle.ok ? ok({ branch, base: base.value, bytes: bundle.value }) : bundle;
  } catch (cause) {
    return err(`cannot read published Codex handoff: ${String(cause)}`);
  } finally {
    if (directory !== undefined) await rm(directory, { recursive: true, force: true });
  }
}

/** Read a regular artifact as data, then give Git a worker-owned snapshot to validate. */
export async function publishCodexHandoff(
  lockDir: string,
  sessionId: string,
  worktree: string,
  commit: string,
  deps: RunDeps,
  env: NodeJS.ProcessEnv,
  attempt?: string,
  /** The upstream that the reconcile step has checked; it takes the place of the approval file. */
  stepUpstream?: string,
): Promise<Result<string, string>> {
  const existing = await readCodexStagingRecord(lockDir, sessionId, worktree);
  if (!existing.ok) return existing;
  if (existing.value === null) return err("no private Git staging for this session");
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(commit)) return err("invalid handoff commit");

  const record = existing.value;
  let snapshot: string | undefined;
  try {
    const bundle = await readBundle(join(record.directory, `handoff-${commit}.bundle`));
    if (!bundle.ok) return bundle;
    snapshot = devdTemp("codex-handoff", pidOwner(), { env });
    await writeFile(join(snapshot, "handoff.bundle"), bundle.value, { mode: 0o600, flag: "wx" });
    const checkpoint = join(lockDir, `codex-published-${sessionId}`);
    const previous = await publishedHead(checkpoint, record.head);
    const upstream =
      stepUpstream ?? (await approvedUpstream(lockDir, sessionId, attempt, previous));
    const confirmed = await publishCodexStaging(
      worktree,
      { branch: record.branch, head: previous },
      join(snapshot, "handoff.bundle"),
      commit,
      deps,
      env,
      upstream,
    );
    if (!confirmed.ok) return confirmed;
    await rename(
      join(snapshot, "handoff.bundle"),
      join(lockDir, `codex-bundle-${sessionId}-${commit}`),
    );
    if (previous === commit) return confirmed;
    const next = join(snapshot, "published");
    await writeFile(next, commit, { mode: 0o600, flag: "wx" });
    await rename(next, checkpoint);
    if (previous !== record.head)
      await rm(join(lockDir, `codex-bundle-${sessionId}-${previous}`), { force: true });
    return confirmed;
  } catch (cause) {
    return err(`cannot read or publish Codex handoff: ${String(cause)}`);
  } finally {
    if (snapshot !== undefined) await rm(snapshot, { recursive: true, force: true });
  }
}
