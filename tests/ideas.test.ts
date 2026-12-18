import { strict as assert } from "node:assert";
import { test } from "node:test";
import { generateIdeas, type IdeaArticle } from "../src/archive/ideas.ts";

const today = new Date("2026-11-10T12:00:00Z");

function article(overrides: Partial<IdeaArticle> = {}): IdeaArticle {
  return {
    articleId: "ar_1",
    title: "Spielbericht",
    eventDate: "2025-11-18",
    tags: ["fußball"],
    lastUsedAt: null,
    unusedPhotos: 4,
    blocked: false,
    rightsOpen: false,
    postponed: false,
    plannedSimilar: false,
    ...overrides,
  };
}

test("anniversary within the window is an idea with explanation", () => {
  const ideas = generateIdeas([article()], { today });
  assert.equal(ideas.length, 1);
  assert.equal(ideas[0]?.kind, "anniversary");
  assert.match(ideas[0]?.whyNow ?? "", /Jahrestag/);
  assert.match(ideas[0]?.whatExisted ?? "", /kein bestätigter/);
  assert.match(ideas[0]?.whatIsNew ?? "", /ungenutzte/);
  assert.equal(JSON.stringify(ideas).includes("reach"), false);
});

test("anniversary outside the window falls back to season or nothing", () => {
  const ideas = generateIdeas([article({ eventDate: "2025-06-18" })], { today });
  // June event in November: no season match, no keyword -> empty.
  assert.equal(ideas.length, 0);
});

test("season idea appears when the event month matches the current season", () => {
  const ideas = generateIdeas([article({ eventDate: "2025-10-01" })], { today });
  assert.equal(ideas[0]?.kind, "season");
  assert.match(ideas[0]?.whyNow ?? "", /Herbst/);
});

test("default cooldown hides recently used series, special occasion overrides", () => {
  const recent = article({ lastUsedAt: "2026-10-20T00:00:00Z" });
  assert.equal(generateIdeas([recent], { today }).length, 0);
  assert.equal(generateIdeas([recent], { today, specialOccasions: new Set(["ar_1"]) }).length, 1);
  const old = article({ lastUsedAt: "2026-06-01T00:00:00Z" });
  assert.equal(generateIdeas([old], { today }).length, 1);
});

test("blocked, rights-open, postponed and already planned series are hidden", () => {
  for (const flag of ["blocked", "rightsOpen", "postponed", "plannedSimilar"] as const) {
    assert.equal(generateIdeas([article({ [flag]: true })], { today }).length, 0, flag);
  }
});

test("never/later/remind-next-year decisions suppress ideas; later expires", () => {
  const never = { ar_1: { kind: "never" as const, at: "2026-01-01T00:00:00Z" } };
  assert.equal(generateIdeas([article()], { today, decisions: never }).length, 0);
  const later = { ar_1: { kind: "later" as const, at: "2026-11-09T00:00:00Z" } };
  assert.equal(generateIdeas([article()], { today, decisions: later }).length, 0);
  const oldLater = { ar_1: { kind: "later" as const, at: "2026-10-01T00:00:00Z" } };
  assert.equal(generateIdeas([article()], { today, decisions: oldLater }).length, 1);
});

test("start view is limited to three ideas, full list keeps all", () => {
  const many = ["a", "b", "c", "d", "e"].map((id) => article({ articleId: id }));
  assert.equal(generateIdeas(many, { today }).length, 3);
  assert.equal(generateIdeas(many, { today, maxIdeas: 10 }).length, 5);
});

test("manual keywords match the current season", () => {
  const ideas = generateIdeas([article({ eventDate: null, tags: ["konzert"] })], {
    today,
    manualKeywords: { ar_1: ["konzert", "sommer"] },
  });
  assert.equal(ideas[0]?.kind, "keyword");
});
