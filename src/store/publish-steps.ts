/**
 * Persisted publish progress contract, shared by the store and the publish
 * layer (jobs.steps_json, publish_targets.steps_json).
 *
 * ONE shape, stored verbatim as JSON:
 * {
 *   precheck: string,                       // "pending" | "ok" | failure marker
 *   quota: { total, usage } | "unavailable",
 *   containers: {
 *     children: string[],                   // carousel child container ids, draft order
 *     parent: string | null,                // feed container OR carousel parent (created LAST)
 *     pages: { index, containerId, mediaId? }[]  // story only, draft order
 *   },
 *   publishedMediaIds: string[],            // feed/carousel: [parent]; story: one per page
 *   publishAttempts: Record<string, boolean>, // CAS flags: parent container id or "story:<index>"
 *   archive: "ok" | "partial",             // job path only (targets keep "ok")
 *   cleanup: "pending" | "ok",              // job path only (targets keep "pending")
 *   warnings: string[]                      // sanitized operator diagnostics
 * }
 *
 * This module is dependency-free on purpose: the store owns the persisted
 * shape (it re-arms and claims fields), the publish layer owns how it is
 * filled. Neither imports the other.
 */

export interface StoryPageProgress {
  index: number;
  containerId: string;
  mediaId?: string;
}

export interface PublishSteps {
  precheck: string;
  quota: { total: number; usage: number } | "unavailable";
  containers: {
    children: string[];
    parent: string | null;
    pages: StoryPageProgress[];
  };
  publishedMediaIds: string[];
  publishAttempts: Record<string, boolean>;
  archive: "ok" | "partial";
  cleanup: "pending" | "ok";
  warnings: string[];
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function emptySteps(): PublishSteps {
  return {
    precheck: "pending",
    quota: "unavailable",
    containers: { children: [], parent: null, pages: [] },
    publishedMediaIds: [],
    publishAttempts: {},
    archive: "ok",
    cleanup: "pending",
    warnings: [],
  };
}

/**
 * Parse stored progress defensively: unknown or broken JSON means "start
 * fresh". Every nested value is type-checked, so a corrupted row resumes
 * safely instead of throwing a TypeError mid-phase.
 */
export function loadStepsFromJson(json: string): PublishSteps {
  try {
    const parsed: unknown = JSON.parse(json);
    if (!isRecord(parsed)) return emptySteps();
    const base = emptySteps();
    const containers = isRecord(parsed["containers"]) ? parsed["containers"] : {};
    const rawChildren = containers["children"];
    const rawPages = containers["pages"];
    const rawQuota = parsed["quota"];
    const quota: PublishSteps["quota"] = rawQuota === "unavailable"
      ? "unavailable"
      : isRecord(rawQuota) && typeof rawQuota["total"] === "number" && typeof rawQuota["usage"] === "number"
        ? { total: rawQuota["total"], usage: rawQuota["usage"] }
        : base.quota;
    return {
      precheck: typeof parsed["precheck"] === "string" ? parsed["precheck"] : base.precheck,
      quota,
      containers: {
        children: Array.isArray(rawChildren)
          ? rawChildren.filter((item): item is string => typeof item === "string")
          : [],
        parent: typeof containers["parent"] === "string" ? containers["parent"] : null,
        pages: Array.isArray(rawPages)
          ? rawPages.flatMap((page): StoryPageProgress[] => {
              if (!isRecord(page)) return [];
              const index = page["index"];
              const containerId = page["containerId"];
              if (typeof index !== "number" || !Number.isInteger(index)) return [];
              if (typeof containerId !== "string" || containerId === "") return [];
              return [{
                index,
                containerId,
                ...(typeof page["mediaId"] === "string" ? { mediaId: page["mediaId"] } : {}),
              }];
            })
          : [],
      },
      publishedMediaIds: Array.isArray(parsed["publishedMediaIds"])
        ? parsed["publishedMediaIds"].filter((item): item is string => typeof item === "string")
        : [],
      publishAttempts: isRecord(parsed["publishAttempts"])
        ? Object.fromEntries(
            Object.entries(parsed["publishAttempts"])
              .filter((entry): entry is [string, true] => entry[1] === true),
          )
        : {},
      archive: parsed["archive"] === "partial" ? "partial" : "ok",
      cleanup: parsed["cleanup"] === "ok" ? "ok" : "pending",
      warnings: Array.isArray(parsed["warnings"])
        ? parsed["warnings"].filter((item): item is string => typeof item === "string")
        : [],
    };
  } catch {
    return emptySteps();
  }
}

/**
 * True when stored progress proves a post may be live (never repost it):
 * a recorded media id or a claimed publish attempt whose outcome is unknown.
 */
export function hasPublishedEvidence(stepsJson: string): boolean {
  const steps = loadStepsFromJson(stepsJson);
  return steps.publishedMediaIds.length > 0 ||
    steps.containers.pages.some((page) => page.mediaId !== undefined) ||
    Object.keys(steps.publishAttempts).length > 0;
}
