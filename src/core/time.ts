/**
 * Local scheduling time is stored as a wall-clock value in `Europe/Vienna`
 * plus an unambiguous UTC instant. DST folds (time twice) and gaps (time
 * never occurs) must be detected instead of silently picked.
 */

export const DEFAULT_TIMEZONE = "Europe/Vienna";

export type LocalTimeIssue = "ambiguous" | "nonexistent" | "ok";

export interface LocalToUtcResult {
  utc: Date | undefined;
  issue: LocalTimeIssue;
  /** Both candidate instants for an ambiguous wall-clock time. */
  candidates: Date[];
}

function formatter(timeZone: string): Intl.DateTimeFormat {
  return new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

/** Wall-clock parts of an instant in the given timezone. */
export function wallClock(instant: Date, timeZone = DEFAULT_TIMEZONE): {
  year: number; month: number; day: number; hour: number; minute: number; second: number;
} {
  const parts = formatter(timeZone).formatToParts(instant);
  const get = (type: Intl.DateTimeFormatPartTypes): number =>
    Number(parts.find((p) => p.type === type)?.value ?? "0");
  return {
    year: get("year"),
    month: get("month"),
    day: get("day"),
    hour: get("hour"),
    minute: get("minute"),
    second: get("second"),
  };
}

/** Offset of a timezone at an instant, in milliseconds (east positive). */
function offsetMs(instant: Date, timeZone: string): number {
  const w = wallClock(instant, timeZone);
  const asUtc = Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, w.second);
  return asUtc - Math.floor(instant.getTime() / 1000) * 1000;
}

/**
 * Convert a wall-clock local time ("2026-12-16T18:00") to UTC.
 * A wall time that occurs twice is `ambiguous` with both candidates; one
 * that never occurs is `nonexistent` with no instant.
 */
export function localToUtc(local: string, timeZone = DEFAULT_TIMEZONE): LocalToUtcResult {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(local);
  if (!match) throw new Error(`invalid local time: ${local}`);
  const [, y, mo, d, h, mi, s] = match;
  const naive = Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s ?? 0));

  const offsets = new Set<number>();
  for (const probe of [naive - 86_400_000, naive, naive + 86_400_000]) {
    offsets.add(offsetMs(new Date(probe), timeZone));
  }
  const candidates = [...offsets]
    .map((offset) => new Date(naive - offset))
    .filter((candidate) => {
      const w = wallClock(candidate, timeZone);
      return (
        w.year === Number(y) && w.month === Number(mo) && w.day === Number(d) &&
        w.hour === Number(h) && w.minute === Number(mi) && w.second === Number(s ?? 0)
      );
    })
    .sort((a, b) => a.getTime() - b.getTime());

  if (candidates.length === 1) return { utc: candidates[0], issue: "ok", candidates };
  if (candidates.length > 1) return { utc: candidates[0], issue: "ambiguous", candidates };
  return { utc: undefined, issue: "nonexistent", candidates: [] };
}

/** Format an instant as local wall-clock time, e.g. for the UI. */
export function formatLocal(instant: Date, timeZone = DEFAULT_TIMEZONE): string {
  const w = wallClock(instant, timeZone);
  const pad = (n: number): string => String(n).padStart(2, "0");
  return `${w.year}-${pad(w.month)}-${pad(w.day)}T${pad(w.hour)}:${pad(w.minute)}`;
}

/**
 * Human-readable warning for a stored wall-clock time at a DST boundary.
 * Ambiguous times list both UTC candidates (the earlier one is the default
 * used by `localToUtc`); a gap has no instant at all. Invalid/unremarkable
 * values produce no warning here — validation happens at approval time.
 */
export function scheduleWarnings(local: string, timeZone = DEFAULT_TIMEZONE): string | null {
  let converted: LocalToUtcResult;
  try {
    converted = localToUtc(local, timeZone);
  } catch {
    return null;
  }
  if (converted.issue === "ambiguous") {
    const [first, second] = converted.candidates.map((candidate) => candidate.toISOString());
    return `ambiguous local time (DST fold): both ${first ?? "?"}/${second ?? "?"} possible`;
  }
  if (converted.issue === "nonexistent") return "local time does not exist (DST gap)";
  return null;
}
