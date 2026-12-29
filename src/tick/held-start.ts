import { isHeldRefusal } from "../core/provider-hold.ts";
import { TickCallError } from "./calls.ts";

/** Throws a deferral when a `devd spawn` run was refused by a held provider: that is a wait, not a failure. */
export function deferHeldStart(res: { exitCode: number; stderr: string }): void {
  const first = res.stderr.split("\n")[0]?.trim() ?? "";
  if (res.exitCode !== 0 && isHeldRefusal(first)) throw new TickCallError(first, true);
}
