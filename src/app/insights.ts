import type { GraphClient, GraphPage } from "../archive/meta-graph.ts";

/**
 * Best posting hours from the Instagram Graph API (issue #102, phase C).
 *
 * Read-only: one Insights call, no publish and no token handling here. The
 * `online_followers` metric needs an Instagram Business account and the
 * matching permission; when it is missing the caller gets an honest
 * `available: false` with a reason code instead of invented times.
 */

export interface HourWeight {
  /** Hour of day (0-23) as reported by Meta. */
  hour: number;
  weight: number;
}

export interface BestTimes {
  available: boolean;
  /** Stable code the UI translates; never a raw Graph error. */
  reason: "not_configured" | "graph_error" | "no_data" | null;
  source: "online_followers" | null;
  hours: HourWeight[];
  /** Peak hours, best first. */
  best: number[];
  fetchedAt: string | null;
}

const CACHE_TTL_MS = 60 * 60 * 1000;
/** A failed Insights read is not retried on every render; one minute is enough. */
const FAILURE_TTL_MS = 60 * 1000;
const cache = new Map<string, { at: number; value: BestTimes }>();
const failures = new Map<string, { at: number; value: BestTimes }>();

/** Test seam: the module cache must not leak between tests. */
export function resetBestTimesCache(): void {
  cache.clear();
  failures.clear();
}

function positiveHour(key: unknown): number | null {
  const hour = Number(key);
  return Number.isInteger(hour) && hour >= 0 && hour <= 23 ? hour : null;
}

/**
 * Tolerant parser for the two documented `online_followers` shapes:
 * - `value` is an object keyed by hour (`{"18": 120, ...}`); Meta already
 *   reports these keys in the account's local hours, so they are used as-is,
 * - or `value` is a number with an `end_time` for the hour it belongs to. That
 *   instant is converted with `Date#getHours()`, i.e. in the runtime's local
 *   timezone: the deployment is expected to run in the account timezone
 *   (`DEFAULT_TIMEZONE`). Pass `timeZone` to interpret it explicitly instead.
 * Unknown shapes are skipped, not guessed.
 */
export function onlineFollowerHours(page: GraphPage, timeZone?: string): HourWeight[] {
  const hourOf = (date: Date): number => {
    if (!timeZone) return date.getHours();
    const part = new Intl.DateTimeFormat("en-US", { hour: "numeric", hour12: false, timeZone })
      .formatToParts(date)
      .find((piece) => piece.type === "hour")?.value;
    return Number(part) % 24;
  };
  const totals = new Map<number, number>();
  const add = (hour: number, weight: number): void => {
    if (!Number.isFinite(weight) || weight <= 0) return;
    totals.set(hour, (totals.get(hour) ?? 0) + weight);
  };
  for (const item of page.data) {
    const name = item["name"];
    if (name !== undefined && name !== "online_followers") continue;
    const values = Array.isArray(item["values"]) ? item["values"] : [];
    for (const raw of values) {
      if (raw === null || typeof raw !== "object") continue;
      const value = (raw as Record<string, unknown>)["value"];
      if (value !== null && typeof value === "object" && !Array.isArray(value)) {
        for (const [key, count] of Object.entries(value as Record<string, unknown>)) {
          const hour = positiveHour(key);
          if (hour !== null) add(hour, Number(count));
        }
      } else if (typeof value === "number") {
        const end = (raw as Record<string, unknown>)["end_time"];
        const date = typeof end === "string" ? new Date(end) : new Date(Number.NaN);
        if (!Number.isNaN(date.getTime())) add(hourOf(date), value);
      }
    }
  }
  return [...totals.entries()]
    .map(([hour, weight]) => ({ hour, weight }))
    .sort((a, b) => a.hour - b.hour);
}

/** Peak hours at >= 80 % of the strongest hour, capped at three. */
export function bestHours(hours: HourWeight[]): number[] {
  if (hours.length === 0) return [];
  const max = Math.max(...hours.map((entry) => entry.weight));
  if (!(max > 0)) return [];
  return hours
    .filter((entry) => entry.weight >= max * 0.8)
    .sort((a, b) => b.weight - a.weight || a.hour - b.hour)
    .slice(0, 3)
    .map((entry) => entry.hour)
    .sort((a, b) => a - b);
}

export function unavailableBestTimes(reason: BestTimes["reason"]): BestTimes {
  return { available: false, reason, source: null, hours: [], best: [], fetchedAt: null };
}

/**
 * One cached Insights read. A success is cached for an hour; a Graph failure
 * for one minute only - a missing permission may be fixed by the operator, so
 * a stale "unavailable" must not hide that for long.
 */
export async function loadBestTimes(options: {
  graph: GraphClient;
  igUserId: string;
  now?: () => Date;
}): Promise<BestTimes> {
  const key = options.igUserId;
  const now = options.now ?? (() => new Date());
  const stamp = now().getTime();
  const cached = cache.get(key);
  if (cached && stamp - cached.at < CACHE_TTL_MS) return cached.value;
  const failed = failures.get(key);
  if (failed && stamp - failed.at < FAILURE_TTL_MS) return failed.value;
  let page: GraphPage;
  try {
    page = await options.graph.get(`/${encodeURIComponent(options.igUserId)}/insights`, {
      metric: "online_followers",
      period: "lifetime",
    });
  } catch {
    const value = unavailableBestTimes("graph_error");
    failures.set(key, { at: stamp, value });
    return value;
  }
  const hours = onlineFollowerHours(page);
  const best = bestHours(hours);
  if (hours.length === 0 || best.length === 0) return unavailableBestTimes("no_data");
  const value: BestTimes = {
    available: true,
    reason: null,
    source: "online_followers",
    hours,
    best,
    fetchedAt: now().toISOString(),
  };
  cache.set(key, { at: now().getTime(), value });
  return value;
}
