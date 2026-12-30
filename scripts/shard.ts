/**
 * The split of `scripts/test-run.sh --shard=K/N`: part K of N holds every Nth file of the list,
 * from the Kth. K counts from 1 to N.
 *
 * usage: bun scripts/shard.ts K/N < files   (prints the files of the part; exit 2 on a bad K/N)
 */

/** K and N of "K/N", or null when it is not two positive integers with K at most N. */
export function parseShard(arg: string): { k: number; n: number } | null {
  const m = /^([1-9][0-9]*)\/([1-9][0-9]*)$/.exec(arg);
  if (!m) return null;
  const k = Number(m[1]);
  const n = Number(m[2]);
  return k <= n ? { k, n } : null;
}

/** The files of part K of N, in the order of the list. */
export function pickShard(files: readonly string[], k: number, n: number): string[] {
  return files.filter((_, i) => i % n === k - 1);
}

if (import.meta.main) {
  const shard = parseShard(process.argv[2] ?? "");
  if (!shard) {
    process.stderr.write(`not a shard K/N with K from 1 to N: ${process.argv[2] ?? ""}\n`);
    process.exit(2);
  }
  const files = (await Bun.stdin.text()).split("\n").filter((l) => l !== "");
  for (const f of pickShard(files, shard.k, shard.n)) process.stdout.write(`${f}\n`);
}
