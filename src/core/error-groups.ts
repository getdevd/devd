export type ErrorGroup = { readonly error: string; readonly count: number };

/** Distinct texts with their counts, most frequent first; equal counts keep first-seen order. */
export function groupErrors(texts: readonly string[]): ErrorGroup[] {
  const counts = new Map<string, number>();
  for (const t of texts) counts.set(t, (counts.get(t) ?? 0) + 1);
  return [...counts].map(([error, count]) => ({ error, count })).sort((a, b) => b.count - a.count);
}
