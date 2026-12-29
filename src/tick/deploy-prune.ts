import { lstatSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { devdHome } from "../core/config.ts";
import type { Store } from "../core/store.ts";

/** How many finished run directories of a project the tick keeps. */
const KEEP_RUNS = 3;

/** What one prune removed. */
export type Pruned = { readonly removed: readonly string[]; readonly freedBytes: number };

/** The bytes of a path and everything under it; 0 for a path that cannot be read. */
function bytesOf(path: string): number {
  try {
    const st = lstatSync(path);
    if (!st.isDirectory()) return st.size;
    return readdirSync(path).reduce((sum, name) => sum + bytesOf(join(path, name)), 0);
  } catch {
    return 0;
  }
}

/** Removes one run directory when it lies directly under a project of `root`; null otherwise. */
function removeRun(root: string, path: string): { path: string; bytes: number } | null {
  const inside = relative(root, path);
  if (inside === "" || inside.startsWith("..") || inside.split(sep).length !== 2) return null;
  const bytes = bytesOf(path);
  try {
    rmSync(path, { recursive: true, force: true });
    return { path, bytes };
  } catch {
    // The next pass tries again.
    return null;
  }
}

/**
 * Removes the old run directories of `project` under `<devd home>/deploy/<project>`. A run
 * directory is named `<commit>-<attempt>`; its place in the order is its `deploy.launch` event,
 * not its name or its modification time. The newest `KEEP_RUNS` runs with a result stay. A run
 * with a launch and no result is in use and always stays, and does not count toward the
 * keep count. A directory that no launch names stays. A removal that fails is skipped, so the
 * tick pass goes on.
 */
export function pruneDeployDirs(
  ctx: { readonly store: Pick<Store, "eachEventNewestFirst" | "eventExists"> },
  env: Readonly<Record<string, string | undefined>>,
  project: string,
): Pruned {
  const root = join(devdHome(env), "deploy");
  const base = join(root, project);
  let names: string[];
  try {
    // The project directory must be a real directory directly under the real deploy root.
    if (realpathSync(base) !== join(realpathSync(root), project)) throw new Error("not inside");
    names = readdirSync(base);
  } catch {
    return { removed: [], freedBytes: 0 };
  }
  const present = new Set(names);
  const removed: string[] = [];
  let freedBytes = 0;
  let finished = 0;
  ctx.store.eachEventNewestFirst("deploy.launch", { project }, (e) => {
    const { commit, attempt } = e.data;
    if (typeof commit !== "string" || typeof attempt !== "number") return true;
    const name = `${commit}-${attempt}`;
    if (!present.has(name)) return true;
    present.delete(name);
    if (!ctx.store.eventExists("deploy.result", { project, commit, attempt }))
      return present.size > 0;
    finished++;
    if (finished > KEEP_RUNS) {
      const gone = removeRun(root, join(base, name));
      if (gone !== null) {
        removed.push(gone.path);
        freedBytes += gone.bytes;
      }
    }
    return present.size > 0;
  });
  return { removed, freedBytes };
}
