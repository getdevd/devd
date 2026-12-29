import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { devdHome } from "./config.ts";

/** The marker file `devdTemp` writes in each folder; `scripts/disk-cleanup.sh` reads it. */
export const TEMP_MARKER = ".devd-temp";

const DAY_S = 24 * 3600;

export type TempOptions = {
  /** The environment that holds `HOME`; default `process.env`. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Seconds after which the cleanup removes the folder, whoever owns it. Default 1 day. */
  readonly maxAgeS?: number;
  /** Seconds before which the cleanup never removes the folder, even when its owner is gone. */
  readonly minAgeS?: number;
};

/** A name that is safe as one path part. */
function part(text: string): string {
  const clean = text.replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+/, "_");
  return clean === "" ? "_" : clean;
}

/**
 * Makes one new private temp folder under `~/.devd/tmp/<kind>/<owner>/` and returns its path.
 * Every temp file or folder of devd comes from here, so the cleanup can find and remove it.
 * `owner` is a card id, or `pid-<pid>` for work that belongs to one process. The marker file
 * names the owner, the creation time (epoch seconds) and the age limits, so the cleanup needs
 * no list of kinds.
 */
export function devdTemp(kind: string, owner: string, opts: TempOptions = {}): string {
  const base = join(devdHome(opts.env ?? process.env), "tmp", part(kind), part(owner));
  mkdirSync(base, { recursive: true, mode: 0o700 });
  const dir = mkdtempSync(join(base, "t-"));
  const createdMs = Date.now();
  const created = Math.floor(createdMs / 1000);
  const lines = [
    `owner=${owner.replace(/[\r\n]/g, " ")}`,
    `created=${created}`,
    // The same time to the millisecond: it orders a saved output against a stored record.
    `created_ms=${createdMs}`,
    `max_age_s=${opts.maxAgeS ?? DAY_S}`,
    `min_age_s=${opts.minAgeS ?? 0}`,
  ];
  writeFileSync(join(dir, TEMP_MARKER), `${lines.join("\n")}\n`, { mode: 0o600 });
  return dir;
}

/** The owner of a temp folder that lives as long as the running process. */
export function pidOwner(): string {
  return `pid-${process.pid}`;
}
