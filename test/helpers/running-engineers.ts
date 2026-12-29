/** A started Engineer row: the reserved row of a start in progress (handle `pending`) is not one. */
export function runningEngineers<T extends { status: string; handle: string }>(rows: T[]): T[] {
  return rows.filter((r) => r.status === "running" && r.handle !== "pending");
}
