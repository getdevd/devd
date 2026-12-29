import { type Config, emQuietHours, emTimezone } from "./config.ts";

const minutesOf = (hhmm: string): number => {
  const [h = "0", m = "0"] = hhmm.split(":");
  return Number(h) * 60 + Number(m);
};

/** The minute of the day at `now` in `zone`. */
function localMinutes(now: number, zone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    hour: "numeric",
    minute: "numeric",
    hourCycle: "h23",
  }).formatToParts(new Date(now));
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  return get("hour") * 60 + get("minute");
}

/**
 * Whether `now` is inside the owner's quiet hours: from the start (included) to the end (not
 * included) in the owner's time zone. The window may cross midnight; equal ends give none.
 */
export function inQuietHours(config: Partial<Config>, now: number): boolean {
  const { start, end } = emQuietHours(config);
  const from = minutesOf(start);
  const to = minutesOf(end);
  if (from === to) return false;
  const at = localMinutes(now, emTimezone(config));
  return from < to ? at >= from && at < to : at >= from || at < to;
}
