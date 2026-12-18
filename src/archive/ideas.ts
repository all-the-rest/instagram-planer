import { DEFAULT_TIMEZONE, wallClock } from "../core/time.ts";
import type { Repository } from "../store/repository.ts";
import { computeCoverage } from "./coverage.ts";

/**
 * Seasonal / anniversary ideas. Pure and explainable:
 * - hides blocked, rights-open, postponed and already-planned series,
 * - default 90-day cooldown per series (a chosen special occasion overrides),
 * - anniversary window ±14 days, Austrian seasons, local Europe/Vienna time,
 * - each idea answers "why now", "what existed", "what is new",
 * - no invented reach forecasts; an empty list is a valid result.
 */

export type IdeaKind = "new" | "anniversary" | "season" | "keyword";

export type IdeaDecisionKind = "created" | "other_photos" | "later" | "remind_next_year" | "never";

export interface IdeaDecision {
  kind: IdeaDecisionKind;
  at: string;
}

export interface IdeaArticle {
  articleId: string;
  title: string;
  eventDate: string | null;
  tags: string[];
  lastUsedAt: string | null;
  unusedPhotos: number | null;
  blocked: boolean;
  rightsOpen: boolean;
  postponed: boolean;
  plannedSimilar: boolean;
  publicationState?: string;
}

export interface Idea {
  articleId: string;
  title: string;
  kind: IdeaKind;
  score: number;
  whyNow: string;
  whatExisted: string;
  whatIsNew: string;
  lastUsedAt: string | null;
  unusedPhotos: number | null;
}

export interface IdeaOptions {
  today: Date;
  timeZone?: string;
  anniversaryWindowDays?: number;
  cooldownDays?: number;
  maxIdeas?: number;
  /** Series the operator explicitly wants to feature despite cooldown. */
  specialOccasions?: Set<string>;
  /** Manual keywords per article, matched against the current season/month. */
  manualKeywords?: Record<string, string[]>;
  decisions?: Record<string, IdeaDecision>;
}

const SEASONS: Record<string, string[]> = {
  winter: ["12", "01", "02"],
  spring: ["03", "04", "05"],
  summer: ["06", "07", "08"],
  autumn: ["09", "10", "11"],
};

const SEASON_LABELS: Record<keyof typeof SEASONS, string> = {
  winter: "Winter",
  spring: "Frühling",
  summer: "Sommer",
  autumn: "Herbst",
};

function seasonOf(month: number): keyof typeof SEASONS {
  const key = Object.entries(SEASONS).find(([, months]) => months.includes(String(month).padStart(2, "0")))?.[0];
  return (key ?? "winter") as keyof typeof SEASONS;
}

function daysBetween(a: Date, b: Date): number {
  return Math.abs(a.getTime() - b.getTime()) / 86_400_000;
}

/** Local Austrian date, falling back to the raw day part for unparsable input. */
function germanDate(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime())
    ? iso.slice(0, 10)
    : date.toLocaleDateString("de-AT", { day: "2-digit", month: "2-digit", year: "numeric" });
}

function daysLabel(days: number): string {
  return days === 1 ? "1 Tag" : `${days} Tagen`;
}

/** Days until the next anniversary (0 = today), using local calendar date. */
function daysUntilAnniversary(eventDate: string, today: Date, timeZone: string): number {
  const event = new Date(eventDate);
  if (Number.isNaN(event.getTime())) return Number.POSITIVE_INFINITY;
  const now = wallClock(today, timeZone);
  const ev = wallClock(event, timeZone);
  let year = now.year;
  const candidate = (y: number): Date => new Date(Date.UTC(y, ev.month - 1, ev.day, 12));
  let diff = (candidate(year).getTime() - Date.UTC(now.year, now.month - 1, now.day, 12)) / 86_400_000;
  if (diff < 0) {
    year += 1;
    diff = (candidate(year).getTime() - Date.UTC(now.year, now.month - 1, now.day, 12)) / 86_400_000;
  }
  return diff;
}

function decisionActive(decision: IdeaDecision | undefined, today: Date): IdeaDecisionKind | null {
  if (!decision) return null;
  if (decision.kind === "never" || decision.kind === "remind_next_year") return decision.kind;
  if (decision.kind === "later") {
    return daysBetween(today, new Date(decision.at)) < 14 ? "later" : null;
  }
  if (decision.kind === "created" || decision.kind === "other_photos") {
    return daysBetween(today, new Date(decision.at)) < 14 ? decision.kind : null;
  }
  return null;
}

export function generateIdeas(articles: IdeaArticle[], options: IdeaOptions): Idea[] {
  const timeZone = options.timeZone ?? DEFAULT_TIMEZONE;
  const window = options.anniversaryWindowDays ?? 14;
  const cooldown = options.cooldownDays ?? 90;
  const maxIdeas = options.maxIdeas ?? 3;
  const ideas: Idea[] = [];
  const now = wallClock(options.today, timeZone);
  const currentSeason = seasonOf(now.month);

  for (const article of articles) {
    if (article.blocked || article.rightsOpen || article.postponed || article.plannedSimilar) continue;
    if ((article.publicationState ?? "published") === "draft") continue;
    const decision = decisionActive(options.decisions?.[article.articleId], options.today);
    if (decision === "never" || decision === "later" || decision === "remind_next_year") continue;

    const special = options.specialOccasions?.has(article.articleId) ?? false;
    if (article.lastUsedAt && !special && daysBetween(options.today, new Date(article.lastUsedAt)) < cooldown) continue;

    const lastUsed = article.lastUsedAt ? `zuletzt genutzt am ${germanDate(article.lastUsedAt)}` : "noch kein bestätigter Feed-Beitrag";
    const whatIsNew =
      article.unusedPhotos !== null && article.unusedPhotos > 0
        ? `${article.unusedPhotos} ungenutzte Aufnahmen verfügbar`
        : "neuer Blickwinkel oder Anlass; keine ungenutzten Aufnahmen erfasst";

    let idea: Idea | null = null;

    if (article.eventDate) {
      const anniversaryIn = daysUntilAnniversary(article.eventDate, options.today, timeZone);
      if (anniversaryIn <= window) {
        const eventYear = new Date(article.eventDate).getUTCFullYear();
        idea = {
          articleId: article.articleId,
          title: article.title,
          kind: "anniversary",
          score: 100 - anniversaryIn,
          whyNow: `Jahrestag des Anlasses ${eventYear} in ${daysLabel(Math.round(anniversaryIn))}`,
          whatExisted: lastUsed,
          whatIsNew,
          lastUsedAt: article.lastUsedAt,
          unusedPhotos: article.unusedPhotos,
        };
      } else {
        const ev = wallClock(new Date(article.eventDate), timeZone);
        if (seasonOf(ev.month) === currentSeason) {
          idea = {
            articleId: article.articleId,
            title: article.title,
            kind: "season",
            score: 50,
            whyNow: `${SEASON_LABELS[currentSeason]} passt zum Anlass vom ${germanDate(article.eventDate)}`,
            whatExisted: lastUsed,
            whatIsNew,
            lastUsedAt: article.lastUsedAt,
            unusedPhotos: article.unusedPhotos,
          };
        }
      }
    }

    const keywords = options.manualKeywords?.[article.articleId] ?? [];
    if (!idea && keywords.length > 0) {
      const haystack = `${currentSeason} ${now.month} ${article.tags.join(" ")}`.toLowerCase();
      const hit = keywords.find((keyword) => haystack.includes(keyword.toLowerCase()));
      if (hit) {
        idea = {
          articleId: article.articleId,
          title: article.title,
          kind: "keyword",
          score: 40,
          whyNow: `manuelles Stichwort „${hit}“ passt zum aktuellen Zeitraum`,
          whatExisted: lastUsed,
          whatIsNew,
          lastUsedAt: article.lastUsedAt,
          unusedPhotos: article.unusedPhotos,
        };
      }
    }

    if (idea) ideas.push(idea);
  }

  return ideas
    .sort((a, b) => b.score - a.score || (a.lastUsedAt ?? "").localeCompare(b.lastUsedAt ?? ""))
    .slice(0, maxIdeas);
}

/** Persist decision in settings; one map, no external reminder service. */
export function loadIdeaDecisions(repo: Repository): Record<string, IdeaDecision> {
  return repo.getSetting<Record<string, IdeaDecision>>("ideas.decisions", {});
}

export function saveIdeaDecision(repo: Repository, articleId: string, kind: IdeaDecisionKind): void {
  const decisions = loadIdeaDecisions(repo);
  decisions[articleId] = { kind, at: new Date().toISOString() };
  repo.setSetting("ideas.decisions", decisions);
}

/** Build the idea input from the current archive. */
export function ideaArticlesFromArchive(repo: Repository): IdeaArticle[] {
  const coverage = computeCoverage(repo);
  const availability = new Map(
    coverage.map((row) => [row.articleId, repo.listFormatAvailability(row.articleId)]),
  );
  return coverage.map((row) => {
    const formats = availability.get(row.articleId) ?? [];
    return {
      articleId: row.articleId,
      title: row.title,
      eventDate: row.eventDate,
      tags: [],
      lastUsedAt: row.lastInstagramUse,
      unusedPhotos: null,
      blocked: formats.some((entry) => entry.state === "blocked" || entry.state === "omitted"),
      rightsOpen: formats.some((entry) => entry.state === "rights_open"),
      postponed: formats.some((entry) => entry.state === "deferred"),
      plannedSimilar: row.plannedJobs > 0,
      publicationState: "published",
    };
  });
}
