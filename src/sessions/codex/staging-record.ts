import { lstat, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import { err, ok, type Result } from "../../core/result.ts";
import type { RunDeps } from "../../core/run.ts";
import { checkCodexStagedChanges, isCardBranchName, prepareCodexStaging } from "./staging.ts";

const StagingRecord = z.strictObject({
  worktree: z.string().refine(isAbsolute),
  directory: z.string().refine(isAbsolute),
  branch: z.string().refine(isCardBranchName, "a card branch"),
  head: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/),
});
export type StagingRecord = z.infer<typeof StagingRecord>;

/** Trusted worker state. Only the separately created Git directory is writable in Codex. */
export async function readCodexStagingRecord(
  lockDir: string,
  sessionId: string,
  worktree: string,
): Promise<Result<StagingRecord | null, string>> {
  const parsedId = z.uuid().safeParse(sessionId);
  if (!parsedId.success) return err("invalid Codex staging session ID");
  const path = join(lockDir, `codex-staging-${parsedId.data}.json`);
  let content: string;
  try {
    content = await readFile(path, "utf8");
  } catch (cause) {
    if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") return ok(null);
    return err(`cannot read Codex staging record: ${String(cause)}`);
  }
  try {
    const record = StagingRecord.parse(JSON.parse(content));
    return record.worktree === worktree
      ? ok(record)
      : err("Codex staging record belongs to a different checkout");
  } catch {
    return err("invalid Codex staging record");
  }
}

/** Writes a file in the lock folder with a rename, so a cut write leaves the old file. */
async function replaceFile(path: string, content: string): Promise<void> {
  const temporary = `${path}.${crypto.randomUUID()}`;
  try {
    await writeFile(temporary, content, { mode: 0o600, flag: "wx" });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

/** Sets the publication checkpoint of a session. */
export async function writeCodexCheckpoint(
  lockDir: string,
  sessionId: string,
  head: string,
): Promise<void> {
  await replaceFile(join(lockDir, `codex-published-${sessionId}`), head);
}

/** Sets the head of the staging record, which a finished publication leaves on the last head. */
export async function writeCodexStagingHead(
  lockDir: string,
  sessionId: string,
  record: StagingRecord,
  head: string,
): Promise<void> {
  await replaceFile(
    join(lockDir, `codex-staging-${sessionId}.json`),
    JSON.stringify(StagingRecord.parse({ ...record, head })),
  );
}

/** Called under the worker sessions lock on start and resume. */
export async function openCodexStagingRecord(
  lockDir: string,
  sessionId: string,
  worktree: string,
  deps: RunDeps,
  env: NodeJS.ProcessEnv,
): Promise<Result<StagingRecord, string>> {
  if (!isAbsolute(worktree)) return err("expected an absolute checkout path");
  const existing = await readCodexStagingRecord(lockDir, sessionId, worktree);
  if (!existing.ok) return existing;
  if (existing.value !== null) {
    const directory = existing.value.directory;
    const entries = await Promise.all([
      lstat(directory).then(
        (status) => status.isDirectory(),
        () => false,
      ),
      lstat(join(directory, "HEAD")).then(
        (status) => status.isFile(),
        () => false,
      ),
      lstat(join(directory, "objects")).then(
        (status) => status.isDirectory(),
        () => false,
      ),
      lstat(join(directory, "index")).then(
        (status) => status.isFile(),
        () => false,
      ),
    ]);
    return entries.every(Boolean)
      ? ok(existing.value)
      : err("private Git staging could not be recovered for this session");
  }
  await mkdir(lockDir, { recursive: true, mode: 0o700 });
  const directory = join(lockDir, `codex-private-${sessionId}`);
  const staged = await prepareCodexStaging(worktree, directory, deps, env);
  if (!staged.ok) return staged;
  const record = { ...staged.value, worktree };
  const path = join(lockDir, `codex-staging-${sessionId}.json`);
  const temporary = `${path}.${crypto.randomUUID()}`;
  try {
    await mkdir(lockDir, { recursive: true, mode: 0o700 });
    await writeFile(temporary, JSON.stringify(record), {
      mode: 0o600,
      flag: "wx",
    });
    await rename(temporary, path);
    return ok(record);
  } catch (cause) {
    await rm(temporary, { force: true }).catch(() => {});
    await rm(record.directory, { recursive: true, force: true }).catch(() => {});
    return err(`cannot create Codex staging record: ${String(cause)}`);
  }
}

async function filePresent(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (cause) {
    if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") return false;
    throw cause;
  }
}

/** The head that the publication last confirmed: the checkpoint, else the recorded head. */
async function publishedHead(lockDir: string, sessionId: string, head: string): Promise<string> {
  const checkpoint = join(lockDir, `codex-published-${sessionId}`);
  return (await filePresent(checkpoint)) ? await readFile(checkpoint, "utf8") : head;
}

/** Fails unless the private `HEAD` names the assigned branch and the branch holds `expected`. */
async function checkPrivateRefs(
  directory: string,
  branch: string,
  expected: string,
): Promise<Result<void, string>> {
  const ref = `refs/heads/${branch}`;
  const currentRef = (await readFile(join(directory, "HEAD"), "utf8")).trim();
  const currentHead = (await readFile(join(directory, ref), "utf8")).trim();
  return currentRef === `ref: ${ref}` && currentHead === expected
    ? ok(undefined)
    : err("private Git has a revision outside the published checkpoint");
}

const indexDigest = async (index: string) =>
  new Bun.CryptoHasher("sha256").update(await readFile(index)).digest("hex");

/** Certify the index while the trusted checkout and its object database are still available. */
export async function checkCodexStagingCleanup(
  lockDir: string,
  sessionId: string,
  worktree: string,
  deps: RunDeps,
  env: NodeJS.ProcessEnv,
): Promise<Result<void, string>> {
  const staged = await readCodexStagingRecord(lockDir, sessionId, worktree);
  if (!staged.ok) return staged;
  if (staged.value === null) return ok(undefined);
  const { directory, head, branch } = staged.value;
  const receipt = join(lockDir, `codex-cleanup-index-${sessionId}`);
  const temporary = `${receipt}.${crypto.randomUUID()}`;
  try {
    const published = await publishedHead(lockDir, sessionId, head);
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(published))
      return err("invalid publication checkpoint");
    const refs = await checkPrivateRefs(directory, branch, published);
    if (!refs.ok) return refs;
    const index = join(directory, "index");
    const digest = await indexDigest(index);
    const checked = await checkCodexStagedChanges(worktree, index, published, deps, env);
    if (!checked.ok) return checked;
    if ((await indexDigest(index)) !== digest)
      return err("private index changed during the cleanup check");
    await writeFile(temporary, digest, { flag: "wx", mode: 0o600 });
    await rename(temporary, receipt);
    return ok(undefined);
  } catch (cause) {
    return err(`cannot verify private Codex staging: ${String(cause)}`);
  } finally {
    await rm(temporary, { force: true });
  }
}

async function retirePrivateGit(
  lockDir: string,
  sessionId: string,
  record: StagingRecord,
): Promise<Result<void, string>> {
  const { directory, branch, head } = record;
  if (directory !== join(lockDir, `codex-private-${sessionId}`))
    return err("private staging is outside the assigned worker directory");
  const retired = `${directory}.retired`;
  if (await filePresent(directory)) {
    const refs = await checkPrivateRefs(
      directory,
      branch,
      await publishedHead(lockDir, sessionId, head),
    );
    if (!refs.ok) return refs;
    const receipt = join(lockDir, `codex-cleanup-index-${sessionId}`);
    if (
      !(await filePresent(receipt)) ||
      (await indexDigest(join(directory, "index"))) !== (await readFile(receipt, "utf8"))
    )
      return err("private Git index has no matching cleanup check");
    await rename(directory, retired);
  }
  await rm(retired, { recursive: true, force: true });
  return ok(undefined);
}

/** Run under the worker sessions lock after the unit is proved ended. */
export async function discardCodexStaging(
  lockDir: string,
  sessionId: string,
  worktree: string,
): Promise<Result<void, string>> {
  const staged = await readCodexStagingRecord(lockDir, sessionId, worktree);
  if (!staged.ok) return staged;
  try {
    if (await filePresent(worktree)) return err("the assigned worktree still exists");
    const record = staged.value;
    if (record !== null) {
      const retired = await retirePrivateGit(lockDir, sessionId, record);
      if (!retired.ok) return retired;
    }
    await rm(join(lockDir, `codex-git-${sessionId}`), { recursive: true, force: true });
    await rm(join(lockDir, `codex-rebase-${sessionId}`), { force: true });
    const bundlePrefix = `codex-bundle-${sessionId}-`;
    for (const name of await readdir(lockDir))
      if (
        name.startsWith(bundlePrefix) &&
        /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(name.slice(bundlePrefix.length))
      )
        await rm(join(lockDir, name), { force: true });
    await rm(join(lockDir, `codex-published-${sessionId}`), { force: true });
    await rm(join(lockDir, `codex-cleanup-index-${sessionId}`), { force: true });
    await rm(join(lockDir, `codex-staging-${sessionId}.json`), { force: true });
    return ok(undefined);
  } catch (cause) {
    return err(`cannot clean private Codex staging: ${String(cause)}`);
  }
}
