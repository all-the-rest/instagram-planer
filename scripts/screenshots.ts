/**
 * UI screenshots for docs/assets, captured from a fully synthetic fixture world.
 *
 * Usage:
 *   IGPLAN_CHROMIUM=/path/to/chrome pnpm screenshots
 *
 * Without IGPLAN_CHROMIUM the installed Google Chrome channel is used (Mac).
 * Synthetic fixtures only; the ideas panel follows the wall clock. Review
 * artifact, not a CI gate.
 */

import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, type Browser, type Page } from "playwright-core";
import { startAppServer } from "../src/app/server.ts";
import { resolveConfig, type AppConfig } from "../src/core/config.ts";
import { openDatabase } from "../src/store/db.ts";
import { Repository } from "../src/store/repository.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = join(HERE, "..", "docs", "assets");
const SESSION = "screenshot-session";
const T = "2026-01-10T09:00:00.000Z";

interface AssetSpec {
  id: string;
  classification: "green" | "yellow";
  width: number;
  height: number;
  altText: string;
  label: string;
  from: string;
  to: string;
  drafts: string[];
}

const ASSETS: AssetSpec[] = [
  { id: "as_000000000001", classification: "green", width: 1080, height: 1350, altText: "Atelier mit Druckpresse", label: "Atelier", from: "#dbe4f0", to: "#8fa8c8", drafts: ["dr_carousel"] },
  { id: "as_000000000002", classification: "yellow", width: 1080, height: 1350, altText: "Gruppe bei der Arbeit am Pressentisch – drei Personen im Bild", label: "Team", from: "#f3e2c7", to: "#c9a86a", drafts: ["dr_carousel"] },
  { id: "as_000000000003", classification: "green", width: 1080, height: 1350, altText: "Detail der Druckplatte", label: "Detail", from: "#d7ecdf", to: "#7fae91", drafts: ["dr_carousel"] },
  { id: "as_000000000004", classification: "green", width: 1080, height: 1920, altText: "Schreibtisch mit Probedruck", label: "Probedruck", from: "#e6ddf2", to: "#9b86bf", drafts: ["dr_story"] },
  { id: "as_000000000005", classification: "green", width: 1080, height: 1350, altText: "Portrait im Seitenlicht", label: "Portrait", from: "#f0dcdc", to: "#bd8a8a", drafts: ["dr_green"] },
  { id: "as_000000000006", classification: "green", width: 1080, height: 1350, altText: "Portrait im Fensterlicht", label: "Portrait II", from: "#e8e0d5", to: "#b9a184", drafts: ["dr_green"] },
  { id: "as_000000000007", classification: "green", width: 1080, height: 1350, altText: "Portrait im Schatten", label: "Portrait III", from: "#dfe3ef", to: "#929bb5", drafts: ["dr_green"] },
];

interface Fixture {
  repo: Repository;
  config: AppConfig;
  close: () => void;
}

/** One tiny world with explicit ids, fixed instants and generated images. */
function seed(images: ReadonlyMap<string, Buffer>): Fixture {
  const dir = mkdtempSync(join(tmpdir(), "igplan-shots-"));
  const config = resolveConfig({ dataDir: join(dir, "data") });
  mkdirSync(config.mediaDir, { recursive: true });
  const db = openDatabase(config.databasePath);
  const repo = new Repository(db);

  repo.upsertAccount({
    id: "acc_main",
    loginMethod: "instagram_login",
    externalAccountId: "ig-424242",
    username: "atelier_beispiel",
  });
  repo.upsertAccount({
    id: "acc_second",
    loginMethod: "unified_login",
    externalAccountId: "ig-777777",
    username: "zweitkonto_beispiel",
  });

  const drafts: { id: string; format: string; caption: string; policyState: string; revision: number }[] = [
    {
      id: "dr_carousel",
      format: "carousel",
      caption: "Jubiläumsabend im Atelier: fünf Jahre Beispielprojekt – Rückblick und Dank an alle, die mitgeholfen haben. #beispiel",
      policyState: "yellow",
      revision: 1,
    },
    {
      id: "dr_story",
      format: "story",
      caption: "Hinter den Kulissen: Druckvorbereitung für die neue Serie.",
      policyState: "unknown",
      revision: 1,
    },
    {
      id: "dr_green",
      format: "feed",
      caption: "Portrait-Serie „Licht im Raum“ ist online – alle Folien im Feed.",
      policyState: "green",
      // One suggestor worked against an older revision: deliberately stale.
      revision: 2,
    },
  ];
  for (const draft of drafts) {
    db.prepare(
      "INSERT INTO drafts (id, revision, format, account_id, source_kind, source_ref, caption, timezone, status, policy_state, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
    ).run(
      draft.id,
      draft.revision,
      draft.format,
      "acc_main",
      "article",
      `art_${draft.id}`,
      draft.caption,
      "Europe/Vienna",
      "draft",
      draft.policyState,
      T,
      T,
    );
  }

  for (const asset of ASSETS) {
    repo.registerAsset({
      id: asset.id,
      classification: asset.classification,
      classificationVersion: "v1",
      contentHash: `hash-${asset.id}`,
      provenance: "export",
    });
    for (const draftId of asset.drafts) {
      repo.addDraftImage(draftId, asset.id, { altText: asset.altText });
    }
    mkdirSync(join(config.mediaDir, asset.id), { recursive: true });
    writeFileSync(join(config.mediaDir, asset.id, "derivative.jpg"), images.get(asset.id) ?? Buffer.alloc(0));
    repo.addRightsDecision({
      id: `rd_${asset.id}`,
      scopeKind: "asset",
      scopeId: asset.id,
      source: "human",
      status: "confirmed",
      rights: "cleared",
      externalProcessing: "allowed",
      instagramAllowed: true,
      aiAllowed: true,
      createdAt: T,
    });
  }

  repo.addComment({
    draftId: "dr_carousel",
    targetKind: "post",
    body: "Bitte Caption kürzen – der erste Satz reicht.",
    author: "human",
    origin: "ui",
    sourceRevision: 1,
  });
  repo.addComment({
    draftId: "dr_carousel",
    targetKind: "image",
    assetId: "as_000000000002",
    body: "Auf diesem Bild ist eine dritte Person – bitte Gelb-Regeln beachten.",
    author: "agent",
    origin: "api",
    sourceRevision: 1,
  });
  db.prepare(
    "INSERT INTO suggestions (id, draft_id, comment_id, base_revision, changes_json, status, created_at) VALUES ('sg_demo01','dr_carousel',NULL,1,?, 'proposed', ?)",
  ).run(JSON.stringify({ caption: "Jubiläum: fünf Jahre Beispielprojekt – danke an alle!" }), T);
  // Fresh suggestion on dr_carousel (Rev. 1), stale on dr_green (Basis 1, aktuell 2),
  // and one already decided item so the state filter shows both sides.
  db.prepare(
    "INSERT INTO suggestions (id, draft_id, comment_id, base_revision, changes_json, status, created_at) VALUES ('sg_demo02','dr_green',NULL,1,?, 'proposed', ?)",
  ).run(JSON.stringify({ caption: "Portrait-Serie „Licht im Raum“ – alle Bilder jetzt im Feed." }), T);
  db.prepare(
    "INSERT INTO suggestions (id, draft_id, comment_id, base_revision, changes_json, status, created_at) VALUES ('sg_demo03','dr_story',NULL,1,?, 'accepted', ?)",
  ).run(JSON.stringify({ caption: "Druckvorbereitung für die neue Serie – hinter den Kulissen." }), T);

  repo.addPersonTag({ draftId: "dr_green", handle: "beispiel_person", role: "mention", confirmed: true });
  repo.addPersonTag({ draftId: "dr_green", handle: "kollegin_beispiel", role: "collaborator" });
  repo.addPersonTag({ draftId: "dr_green", handle: "fotograf_beispiel", role: "image_tag", assetId: "as_000000000005", x: 0.42, y: 0.31 });

  const articles: { id: string; title: string; eventDate?: string; publicationState?: "published" | "unknown" }[] = [
    { id: "art_jub", title: "Jubiläum im Atelier", eventDate: "2025-12-15" },
    // Deliberately incomplete publication state for the "unvollständig" filter.
    { id: "art_gap", title: "Backstage-Serie", publicationState: "unknown" },
    { id: "art_portrait", title: "Portrait-Serie" },
  ];
  for (const article of articles) {
    repo.upsertArticle({
      id: article.id,
      title: article.title,
      ...(article.eventDate === undefined ? {} : { eventDate: article.eventDate }),
      publicationState: article.publicationState ?? "published",
    });
  }
  // One article from last year with no Instagram use: a seasonal idea.
  const lastYear = new Date();
  lastYear.setFullYear(lastYear.getFullYear() - 1);
  repo.upsertArticle({
    id: "art_seasonal",
    title: "Wintermarkt vor einem Jahr",
    eventDate: lastYear.toISOString().slice(0, 10),
    publicationState: "published",
  });
  repo.upsertMedia({ id: "ig_1001", accountId: "acc_main", mediaType: "IMAGE", timestampUtc: "2026-03-09T10:00:00.000Z", origin: "own" });
  repo.upsertMedia({ id: "ig_1002", accountId: "acc_main", mediaType: "IMAGE", timestampUtc: "2026-03-10T10:00:00.000Z", origin: "own" });
  repo.upsertMedia({ id: "ig_1003", accountId: "acc_main", mediaType: "IMAGE", timestampUtc: "2026-03-11T10:00:00.000Z", origin: "own" });
  repo.upsertLink({ kind: "article_post", articleId: "art_jub", mediaId: "ig_1001", status: "confirmed", evidence: "own_publish", evidenceLevel: 2 });
  repo.upsertLink({ kind: "article_post", articleId: "art_portrait", mediaId: "ig_1002", status: "confirmed", evidence: "own_publish", evidenceLevel: 2 });
  // Verified photo links give the Jubiläum card a real local preview and show
  // that more shots than posts are available; other series use the honest
  // placeholder (no linked image data).
  repo.upsertLink({ kind: "photo_media", articleId: null, assetId: "as_000000000001", mediaId: "ig_1001", status: "confirmed", evidence: "visual", evidenceLevel: 3 });
  repo.upsertLink({ kind: "photo_media", articleId: null, assetId: "as_000000000002", mediaId: "ig_1001", status: "confirmed", evidence: "visual", evidenceLevel: 3 });
  repo.upsertSyncState({ source: "instagram", accountId: "acc_main", lastSuccessAt: "2026-03-10T00:00:00.000Z", status: "success", warnings: [] });

  return {
    repo,
    config,
    close: () => {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** Draw a decodable demo JPEG in the browser: no image tooling required. */
async function syntheticJpeg(page: Page, asset: AssetSpec): Promise<Buffer> {
  await page.setViewportSize({ width: asset.width, height: asset.height });
  const font = Math.round(asset.width / 22);
  await page.setContent(
    `<body style="margin:0"><div style="width:${asset.width}px;height:${asset.height}px;display:grid;place-items:center;background:linear-gradient(160deg,${asset.from},${asset.to});font:600 ${font}px system-ui,sans-serif;color:#fff"><span style="background:rgba(0,0,0,.4);padding:.2em .5em;border-radius:.3em">${asset.label}</span></div></body>`,
  );
  return page.screenshot({ type: "jpeg", quality: 85 });
}

async function waitForImage(page: Page, selector = "#main-image"): Promise<void> {
  // Browser-side expression as a string: the project has no DOM lib types.
  await page.waitForFunction(
    "(sel) => { const img = document.querySelector(sel); return !!img && img.complete && img.naturalWidth > 0; }",
    selector,
  );
}

/** Bump a draft revision outside the UI to exercise the stale-print path. */
async function bumpRevision(page: Page, draftId: string): Promise<void> {
  await page.evaluate(`(async () => {
    const t = document.querySelector("meta[name=session-token]")?.getAttribute("content") ?? "";
    const h = { "content-type": "application/json", "x-session-token": t };
    const c = await (await fetch("/api/v1/drafts/${draftId}", { headers: h })).json();
    const p = await fetch("/api/v1/drafts/${draftId}", { method: "PATCH", headers: { ...h, "if-match": '"' + String(c.revision) + '"' }, body: JSON.stringify({ caption: c.caption }) });
    if (!p.ok) throw new Error("revision bump failed: " + p.status);
  })()`);
}

/** Draft switches are fire-and-forget; the editor must show the new draft before acting on it. */
async function selectDraft(page: Page, id: string): Promise<void> {
  await page.locator(`.draft-switcher [data-draft="${id}"]`).click();
  await page.waitForFunction(`document.querySelector('.draft-switcher button[data-draft="${id}"]')?.classList.contains('active')`); }

/** An in-flight poll can consume a bump via auto-reload; retry until the print is stale. */
async function forceStale(page: Page, draftId: string): Promise<void> {
  for (let i = 0; i < 4; i++) { await bumpRevision(page, draftId); if (await page.locator("#sheet-content .sheet-stale").count()) return;
    await page.locator("#sheet-content .sheet-stale").waitFor({ timeout: 6000 }).catch(() => {}); }
  throw new Error("stale print never appeared after four bumps");
}

async function shoot(page: Page, name: string, fullPage = true): Promise<void> {
  // Modal captures use viewport mode: fullPage paints fixed backdrops only to
  // the first viewport seam, which would show an honest CSS rule falsely.
  await page.screenshot({ path: join(OUT, name), fullPage });
  // Text evidence of what the pixels show: the capture fails on wrong state.
  const summary = await page.evaluate(
    "(() => { const text = (s) => document.querySelector(s)?.textContent?.trim() ?? ''; return {" +
      "title: text('#draft-title'), gallery: document.querySelectorAll('#draft-gallery .gallery-card').length," +
      "tiles: document.querySelectorAll('#lighttable .lt-tile').length, warnings: document.querySelectorAll('#draft-editor .warn').length," +
      "inspector: document.querySelectorAll('#inspector .comment').length, people: document.querySelectorAll('#inspector .tag').length," +
      "review: text('.review-head strong'), riskZones: document.querySelectorAll('.risk-zone').length," +
      "grid: document.querySelectorAll('.grid-3 .grid-cell').length, actions: document.querySelectorAll('#action-content .action').length," +
      "ideas: document.querySelectorAll('#ideas .idea-card').length, coverage: document.querySelectorAll('#coverage-table tbody tr').length," +
      "decisions: document.querySelectorAll('#decision-list .decision-row').length, staleDecisions: document.querySelectorAll('#decision-list .decision-row.stale').length," +
      "suggestions: document.querySelectorAll('#inspector .suggestion').length, preview: document.querySelectorAll('.preview-badge').length," +
      "series: document.querySelectorAll('#series-grid .series-card').length, seriesThumbs: document.querySelectorAll('#series-grid .series-thumb img').length," +
      "sheet: document.querySelector('#approval-sheet').classList.contains('hidden') ? 0 : 1, sheetMedia: document.querySelectorAll('#sheet-content .sheet-tile').length," +
      "sheetIssues: document.querySelectorAll('#sheet-content .sheet-issues li').length, sheetAlts: document.querySelectorAll('#sheet-content .sheet-alt').length," +
      "reasonDe: (document.querySelector('#series-grid')?.textContent || '').includes('Kein Treffer im geprüften Bereich') ? 1 : 0, accountChip: text('#account-chip .chip-name'), chipStatus: text('#account-chip .chip-status')," +
      "accountTags: document.querySelectorAll('.account-tag').length, agentPanel: document.querySelector('#agent-sheet').classList.contains('hidden') ? 0 : 1," +
      "emptyState: document.querySelectorAll('.gallery-empty strong').length, globalHint: document.querySelector('#global-hint').classList.contains('hidden') ? 0 : 1," +
      "hero: text('#hero h2'), cta: text('#hero .hero-cta'), collapsedGallery: document.querySelector('#gallery-section')?.classList.contains('hidden-way') ? 1 : 0, contactSheet: document.querySelectorAll('.contact-sheet').length," +
      "decisionPriority: document.querySelectorAll('.decision-priority').length, decisionThumbs: document.querySelectorAll('#decision-list .decision-thumb').length," +
      "agentInline: document.querySelectorAll('.agent-inline:not(.hidden) .agent-task').length, contextPrompt: text('.agent-inline:not(.hidden) .agent-task-prompt'), publicLabels: document.querySelectorAll('.public-label').length, internalLabels: document.querySelectorAll('.internal-label').length," +
      "staleSheet: document.querySelectorAll('#sheet-content .sheet-stale').length, sheetSections: document.querySelectorAll('#sheet-content .sheet-section h3').length," +
      "attention: text('.decision-head h2'), heroHidden: document.querySelector('#hero').classList.contains('hidden') ? 1 : 0," +
      "}; })()",
  );
  process.stdout.write(`captured ${name} ${JSON.stringify(summary)}\n`);
}

async function capture(page: Page, baseUrl: string): Promise<void> {
  await page.setViewportSize({ width: 1440, height: 960 });
  await page.goto(baseUrl);
  await page.addStyleTag({ content: ".topbar, .account-panel, .global-hint, .decision-panel, .operator-panel, .action-bar { position: static !important; }" +
    " .decision-panel, .account-panel { max-height: none !important; overflow: visible !important; }" });
  await page.waitForFunction("document.querySelector('#account-chip .chip-status')?.textContent?.includes('Verbunden')");
  const chipText = await page.locator("#account-chip").innerText();
  assert.match(chipText, /@atelier_beispiel/u, "chip must show the connected account");
  assert.match(chipText, /Verbunden/u, "chip status needs text, not color alone");
  assert.match(chipText, /2 Konten/u, "chip always states the account count");

  await page.locator("#draft-gallery .gallery-card").first().waitFor();
  await shoot(page, "01-galerie.png");
  assert.match(await page.locator("#draft-gallery .gallery-card .account-tag").first().innerText(), /@/u, "gallery card shows target account");
  assert.match(await page.locator("#hero h2").innerText(), /\w/u, "hero shows a working title");
  assert.match(await page.locator("#hero .hero-cta").innerText(), /Weiterarbeiten/u, "hero has a single clear main action");
  assert.equal(await page.locator("#agent-inline .agent-task").count(), 4, "home shows the inline agent tasks"); assert.equal(await page.locator("#new-draft-toggle").count(), 1, "gallery has a real create entry");
  assert.match(await page.locator("#agent-inline .agent-inline-head strong").innerText(), /Mit deinem Agenten arbeiten/u);
  const homePrompt = await page.locator("#agent-inline .agent-task-prompt").first().innerText();
  assert.match(homePrompt, /Prüfe meine Entwürfe/u, "no draft open uses the general task");
  assert.ok(!/<id>/u.test(await page.locator("#agent-inline").innerText()), "no placeholder ids in home prompts");
  const copyLabels = await page.locator("#agent-inline [data-copy-inline]").evaluateAll((nodes) => nodes.map((node) => node.getAttribute("aria-label") || "")); assert.ok(copyLabels.every((label) => label.startsWith("Prompt kopieren:")), "copy buttons are distinguishable");

  await page.locator("#account-chip").click();
  await page.locator("#account-panel:not(.hidden) .account-detail").first().waitFor();
  const accountDetails = await page.locator("#account-panel").innerText();
  assert.match(accountDetails, /igplan accounts refresh/u);
  assert.match(accountDetails, /igplan accounts disconnect/u);
  assert.match(accountDetails, /Login:/u);
  await page.locator("#account-chip").click();

  await page.locator('#hero [data-draft="dr_carousel"]').click();
  await page.locator("#draft-title").waitFor();
  assert.equal(await page.evaluate("document.activeElement?.id"), "back-to-gallery", "opening a draft moves focus into the editor");
  await waitForImage(page);
  await page.locator('#lighttable .lt-tile[data-asset="as_000000000002"]').click();
  await page.evaluate("window.scrollTo(0, 0)");
  await shoot(page, "02-leuchttisch.png");
  assert.match(await page.locator("#draft-editor .editor-top .account-tag").innerText(), /@/u, "image stage shows target account");
  assert.equal(await page.locator("#gallery-section").getAttribute("class"), "gallery-section hidden-way", "gallery collapses after opening a draft");
  assert.match(await page.locator("#inspector .check-question").innerText(), /Prüffrage/u, "check question comes first in inspector");
  assert.equal(await page.locator("#hero").getAttribute("class"), "hero hidden", "hero disappears in the workspace");
  assert.equal(await page.locator("#agent-inline-editor .agent-task").count(), 0, "workspace bar stays compact");
  assert.match(await page.locator("#agent-inline-editor .agent-inline-head").innerText(), /Aufgaben anzeigen/u);
  await page.locator("[data-agent-inline-toggle]").click();
  assert.ok(await page.evaluate("document.activeElement?.hasAttribute('data-agent-inline-toggle')"), "toggle keeps focus");
  const contextPrompts = await page.locator("#agent-inline-editor .agent-task-prompt").allInnerTexts();
  assert.match(contextPrompts[0] ?? "", /dr_carousel/u, "draft id is inserted");
  assert.match(contextPrompts[2] ?? "", /Bild 2 .*#000002/u, "image number and asset id are inserted");
  assert.ok(!contextPrompts.some((text) => /<id>/u.test(text)), "no placeholder ids in context prompts");
  await page.locator("[data-agent-inline-toggle]").click();
  assert.match(await page.locator("#mode-stage").getAttribute("class") ?? "", /primary/u, "stage tab is active");
  assert.equal(await page.locator("#mode-stage").getAttribute("aria-pressed"), "true", "active mode is announced");
  assert.equal(await page.locator(".draft-switcher button.active").getAttribute("aria-current"), "true", "open draft is announced");
  assert.ok(await page.locator("#mode-close").isDisabled(), "close is always present");
  assert.match(await page.locator("#draft-editor").innerText(), /beitragsweit schützenswert/u, "yellow rule wording is consistent");
  assert.match(await page.locator("#inspector").innerText(), /keine Namen, Handles, Tags, Co-Autoren, Orte oder Links/u);
  assert.match(await page.locator("#inspector").innerText(), /Ist das wirklich die Person/u, "full person wording");
  assert.ok(await page.locator("#inspector .comment").evaluateAll((nodes) => nodes.every((node) => node.querySelectorAll(".internal-label").length === 1)), "one internal badge per comment");
  assert.match(await page.locator("#lighttable").innerText(), /1 Notiz\b/u, "singular plural");
  assert.match(await page.locator("#inspector .public-label").first().innerText(), /öffentlich/u);
  assert.match(await page.locator("#inspector .internal-label").first().innerText(), /intern/u);
  assert.match(await page.locator("#approval-hint").innerText(), /dokumentiert/u, "local memo is not a documented check");
  await page.locator("#reviewed-toggle").check(); await page.waitForFunction("document.querySelector('#status')?.textContent?.includes('Für mich gemerkt')");
  assert.equal(await page.evaluate("document.activeElement?.id"), "reviewed-toggle", "passive checklist keeps focus");
  await page.locator("#reviewed-toggle").uncheck();

  await page.locator("#mode-post").click();
  await page.locator(".review-panel .phone.feed").waitFor();
  await waitForImage(page, ".media-stage img");
  await shoot(page, "03-pruefmodus-beitrag.png");

  const orderNow = () => page.evaluate(
    "Array.from(document.querySelectorAll('#lighttable .lt-tile')).map((tile) => tile.dataset.asset).join(',')",
  );
  assert.equal(await orderNow(), "as_000000000001,as_000000000002,as_000000000003");
  await page.locator('#lighttable .lt-tile[data-asset="as_000000000002"] [data-op="down"]').click();
  await page.waitForFunction("document.querySelectorAll('#lighttable .lt-tile')[1]?.dataset.asset === 'as_000000000003'");
  await page.locator("#undo-btn").click();
  await page.waitForFunction("document.querySelectorAll('#lighttable .lt-tile')[1]?.dataset.asset === 'as_000000000002'");

  await selectDraft(page, "dr_story");
  await page.locator("#mode-post").click();
  await page.locator(".review-panel .phone.story").waitFor();
  await page.locator("#risk-toggle").check();
  await waitForImage(page, ".story-frame img");
  await shoot(page, "04-story-risikozonen.png");
  const storyBox = await page.locator(".story-frame").boundingBox();
  assert.ok(storyBox && Math.abs(storyBox.width / storyBox.height - 9 / 16) < 0.01, "story frame must be 9:16");

  await selectDraft(page, "dr_green");
  await page.locator("#mode-image").click();
  await waitForImage(page, "#zoom-image");
  await page.locator('.zoom-wrap[data-fit="done"]').waitFor();
  await shoot(page, "05-bildpruefung.png");

  await page.locator("#mode-profile").click();
  await page.locator(".grid-3 .grid-cell").first().waitFor();
  await shoot(page, "06-profilraster.png");
  assert.match(await page.locator(".review-head").innerText(), /Bildübersicht/u, "grid must not claim to be a profile of separate posts");
  assert.match(await page.locator("#mode-profile").innerText(), /Übersicht/u, "mode must be named honestly");

  await page.locator("#tab-archive").click();
  assert.equal(await page.evaluate("document.activeElement?.id"), "tab-archive", "side-effect closeAgent must not steal focus");
  await page.locator("#ideas .idea-card").first().waitFor();
  assert.equal(await page.locator("#coverage-detail").getAttribute("class"), "hidden", "detail table stays collapsed by default");
  await shoot(page, "07-archiv.png");
  assert.ok((await page.locator("#ideas .contact-sheet").count()) > 0, "ideas show available photos as a contact sheet");

  await page.locator("#decision-toggle").click();
  await page.locator("#decision-list .decision-row").first().waitFor();
  await shoot(page, "08-entscheidungen.png");
  assert.match(await page.locator(".decision-head h2").innerText(), /Was braucht deine Aufmerksamkeit/u);
  assert.ok(await page.locator("#drafts-view").isVisible());
  assert.ok(!(await page.locator("#archive-view").isVisible()), "attention replaces the archive view");
  assert.equal(await page.locator("#decision-list .decision-priority").count(), 2, "blockers and optional suggestions are separated");
  assert.ok((await page.locator("#decision-list .decision-thumb").count()) > 0, "affected images appear as thumbnails");
  assert.match(await page.locator("#decision-list").innerText(), /offen: 3/u, "stale entries are not counted as open");
  assert.match(await page.locator("#decision-badge").innerText(), /3/u, "badge excludes stale entries");
  assert.match(await page.locator("#decision-list").innerText(), /2 Personen unbestätigt/u, "plural is correct");
  const order = await page.locator("#decision-list .decision-row").evaluateAll((nodes) => nodes.map((node) => node.className));
  assert.match(order[0], /sight|conflict|person/u, "real blockers come first");

  await page.locator('[data-decision^="sight:"]').first().click();
  await page.waitForFunction("document.querySelector('#inspector .insp-tabs button.active')?.dataset.tab === 'image' && !!document.querySelector('#zoom-image')");
  assert.ok(await page.evaluate("!!document.activeElement?.closest('#inspector, #conflict-banner')"), "focus lands on the next task");
  await selectDraft(page, "dr_green"); await page.locator('#inspector [data-tab="people"]').click();
  await page.locator("#inspector [data-allow]").first().click(); assert.ok(await page.evaluate("document.activeElement?.closest('.person-decision')"), "allow keeps focus on the person card");

  await page.locator("#decision-toggle").click();
  await page.locator("#tab-drafts").click();
  await selectDraft(page, "dr_carousel");
  await page.locator('#inspector [data-tab="suggestions"]').click();
  await page.locator("#inspector .suggestion").first().waitFor();
  await page.locator('[data-preview-suggestion="sg_demo01"]').click();
  await page.locator(".preview-badge").waitFor();
  await shoot(page, "09-vorschlag-vorschau.png");
  assert.equal(await page.locator("#inspector .mini-preview").count(), 0, "proposed caption is not repeated three times");

  await page.locator("#tab-archive").click();
  await page.locator("#series-grid .series-card").first().waitFor(); assert.ok(await page.locator("#series-grid [data-series-draft]").count() > 0, "series card can start a draft"); await page.locator("#series-grid .series-menu").first().evaluate((node) => { node.open = true; });
  await shoot(page, "10-archiv-serien.png");
  assert.match(await page.locator("#series-grid").innerText(), /Kein Treffer im geprüften Bereich/u, "coverage reason must be German");
  await page.locator("#series-filter").selectOption("unclear");
  await page.waitForFunction("document.querySelectorAll('#series-grid .series-card').length === 1");
  await page.locator("#series-filter").selectOption("all");

  await page.locator("#tab-drafts").click();
  await selectDraft(page, "dr_carousel");
  await page.locator("#draft-title").waitFor();
  await page.locator("#sheet-open").click();
  await page.locator("#sheet-content .sheet-issues li").first().waitFor();
  await shoot(page, "11-freigabeabzug.png", false);
  assert.match(await page.locator("#sheet-content .sheet-account .account-tag").innerText(), /@/u, "release sheet shows target account prominently");
  const sheetHeadings = await page.locator("#sheet-content .sheet-section h3").allInnerTexts();
  assert.deepEqual(sheetHeadings, ["Vor der Freigabe erforderlich", "Optionale Vorschläge", "Das wird veröffentlicht"]);
  assert.ok((await page.locator("#sheet-content .public-label").count()) >= 4, "public fields are labelled in the print");
  const publicAlt = await page.locator("#sheet-content .sheet-tile.yellow .sheet-alt").innerText();
  assert.match(publicAlt, /drei Personen im Bild/u, "yellow alt text must be fully visible");
  assert.ok(!/gelb markiert für die Sichtprüfung/u.test(publicAlt), "internal check info never in a public alt text");
  assert.match(await page.locator("#sheet-content .sheet-tile.yellow").innerText(), /gelb – Sichtprüfung/u, "yellow status is shown separately");
  assert.equal(await page.locator("#sheet-content button").count(), 1, "sheet has only a close control, no release button");
  assert.match(await page.locator("#sheet-content .sheet-issues strong").innerText(), /Offene Risiken/u);
  assert.equal(await page.locator("#sheet-content .sheet-meta").count(), 1, "technical metadata follows the visual copy");
  assert.match(await page.locator("#sheet-content").innerText(), /Personen-Markierungen/iu);
  const noteText = await page.locator("#sheet-content .sheet-note").innerText();
  assert.match(noteText, /und löst keine Freigabe aus/u, "full warning sentence is present");
  const noteBox = await page.locator("#sheet-content .sheet-note").boundingBox();
  const sheetBox = await page.locator("#sheet-content").boundingBox();
  assert.ok(noteBox && sheetBox && noteBox.y + noteBox.height <= sheetBox.y + sheetBox.height + 2, "warning fits in the modal");
  await page.locator("#sheet-close").click();
  await selectDraft(page, "dr_green");
  await page.locator("#sheet-open").click();
  await forceStale(page, "dr_green");
  assert.equal(await page.evaluate("document.activeElement?.id"), "sheet-reload", "poll keeps focus inside the modal");
  assert.match(await page.locator("#sheet-content .sheet-stale").innerText(), /Freigabeabzug veraltet – neu laden/u);
  assert.match(await page.locator("#status").innerText(), /veraltet/u, "stale print is announced");
  // reloadSheet's openDraft window lets an in-flight poll advance the draft to
  // the new revision, leaving no mismatch to detect. Close and reopen in one
  // JS task so no poll can interleave between the two clicks.
  await page.evaluate("document.querySelector('#sheet-close').click(); document.querySelector('#sheet-open').click();");
  await page.locator("#sheet-details").click(); await forceStale(page, "dr_green");
  assert.equal(await page.evaluate("document.activeElement?.id"), "sheet-details", "summary keeps focus across re-render");
  await page.locator("#sheet-reload").click();
  await page.locator("#sheet-content .sheet-stale").waitFor({ state: "detached" });
  assert.equal(await page.evaluate("document.activeElement?.id"), "sheet-close", "modal keeps focus");
  await page.locator("#sheet-close").click();
  assert.equal(await page.evaluate("document.activeElement?.id"), "sheet-open", "focus returns to a live sheet trigger");

  await selectDraft(page, "dr_story");
  await page.locator("#action-content [data-action=\"approve\"]").click();
  await page.locator("#sheet-content .sheet-caption").waitFor();
  assert.equal(await page.locator("#sheet-content .sheet-issues").count(), 0);
  await page.locator("#sheet-close").click();
  await selectDraft(page, "dr_green");
  await page.locator("#sheet-open").click();
  assert.match(await page.locator("#sheet-content").innerText(), /fotograf_beispiel · Bildmarkierung · unbestätigt/iu, "person markers appear in the print");
  await page.locator("#sheet-close").click();

  await page.locator("#agent-toggle").click();
  assert.equal(await page.evaluate("document.activeElement?.id"), "agent-close", "agent dialog takes focus");
  await page.locator("#agent-content .prompt-card").first().waitFor();
  await shoot(page, "12-konto-agent.png", false);
  assert.equal(await page.locator("#decision-badge").innerText(), "3", "badge stays consistent behind the dialog");
  assert.equal(await page.locator("#agent-content [data-copy-prompt]").count(), 4);
  assert.match(await page.locator("#agent-content h2").innerText(), /Unterstützung durch den Agenten/u);
  const sectionOrder = await page.locator("#agent-content h4").evaluateAll((nodes) => nodes.map((node) => node.textContent ?? ""));
  assert.match(sectionOrder[0], /Im Alltag/u, "practical tasks come before technical setup");
  assert.match(sectionOrder[1], /Technische Einrichtung/u);
  const agentText = await page.locator("#agent-content").innerText();
  assert.match(agentText, /Installationsanleitung kopieren/u);
  assert.match(agentText, /SKILL\.md/u);
  assert.match(agentText, /IGPLAN_AGENT_TOKEN/u);
  assert.ok(!/Entwurf anlegen/u.test(agentText), "agent examples must not promise draft creation");
  const dialogPrompts = await page.locator("#agent-content .prompt-card code").allInnerTexts();
  assert.ok(!dialogPrompts.some((text) => /<id>/u.test(text)), "no placeholder ids in the dialog either");
  assert.ok(!/Synchronisiere das Archiv/u.test(agentText), "no sync precondition in daily tasks");
  assert.match(dialogPrompts[0] ?? "", /Prüfe Entwurf dr_/u, "dialog prompts use the concrete draft id");
  await page.locator("#agent-close").click();
  assert.equal(await page.evaluate("document.activeElement?.id"), "agent-toggle", "agent focus returns to the trigger");

  await page.locator('#inspector [data-tab="post"]').click();
  await page.evaluate(`(() => { const c = document.querySelector("#caption"); c.value = "Kurzer Test-Caption"; c.dispatchEvent(new Event("input", { bubbles: true })); document.querySelector("#back-to-gallery").click(); })()`);
  await page.locator("#gallery-section:not(.hidden-way)").waitFor();
  await page.locator('#draft-gallery .gallery-card[data-draft="dr_green"]').click();
  await page.locator('#inspector [data-tab="post"]').click();
  assert.equal(await page.locator("#caption").inputValue(), "Kurzer Test-Caption", "debounced caption survives navigation");
  await page.locator("#back-to-gallery").click();
  await page.locator("#hero .hero-cta").waitFor();
  assert.equal(await page.evaluate("document.activeElement?.id"), "gallery-heading", "back returns focus to the gallery");
  assert.match(await page.locator('#draft-gallery .gallery-card[data-draft="dr_green"]').innerText(), /Kurzer Test-Caption/u, "card title follows the saved caption");
  await (await import("./draft-flow-check.ts")).verifyDraftFlow(page);
}

/** Minimal world: one connected account, no drafts at all. */
function seedEmpty(): Fixture {
  const dir = mkdtempSync(join(tmpdir(), "igplan-shots-empty-"));
  const config = resolveConfig({ dataDir: join(dir, "data") });
  mkdirSync(config.mediaDir, { recursive: true });
  const db = openDatabase(config.databasePath);
  const repo = new Repository(db);
  repo.upsertAccount({
    id: "acc_main", loginMethod: "instagram_login", externalAccountId: "ig-424242", username: "atelier_beispiel",
  });
  return { repo, config, close: () => { db.close(); rmSync(dir, { recursive: true, force: true }); } };
}

async function main(browser: Browser): Promise<void> {
  const page = await browser.newPage();
  const images = new Map<string, Buffer>();
  for (const asset of ASSETS) images.set(asset.id, await syntheticJpeg(page, asset));

  const fixture = seed(images);
  const server = await startAppServer({ config: fixture.config, repo: fixture.repo, sessionToken: SESSION });
  try {
    mkdirSync(OUT, { recursive: true });
    await capture(page, server.url);
  } finally {
    await server.close();
    fixture.close();
  }

  const emptyFixture = seedEmpty(); const emptyServer = await startAppServer({ config: emptyFixture.config, repo: emptyFixture.repo, sessionToken: SESSION });
  try {
    await page.goto(emptyServer.url);
    await page.addStyleTag({ content: ".topbar, .account-panel, .global-hint, .decision-panel, .operator-panel, .action-bar { position: static !important; }" });
    await page.locator("#draft-gallery .gallery-empty strong").waitFor(); assert.equal(await page.locator("#new-draft-toggle").count(), 1, "empty gallery can still create");
    await shoot(page, "13-leere-galerie.png");
    assert.match(await page.locator("#draft-gallery .gallery-empty").innerText(), /Noch keine Entwürfe/u);
    assert.equal(await page.locator("#draft-gallery .gallery-card").count(), 0);
    assert.match(await page.locator("#hero h2").innerText(), /Welche Geschichte möchtest du erzählen/u);
    assert.match(await page.locator("#hero .hero-cta").innerText(), /Bildserie im Archiv finden/u);
    await page.locator("#hero .hero-cta").click(); assert.equal(await page.evaluate("document.activeElement?.id"), "tab-archive", "view switch keeps focus");
    assert.equal(await page.locator("#agent-inline .agent-task").count(), 1, "empty home only offers archive tasks");
    assert.match(await page.locator("#agent-inline .agent-task-prompt").first().innerText(), /Archiv-Abdeckung/u);
    assert.match(await page.locator("#agent-inline").innerText(), /Sobald Entwürfe vorhanden sind/u);
    assert.match(await page.locator("#account-chip").innerText(), /1 Konto/u, "single account is inflected");
    assert.equal(await page.locator("#hero .btn:not(.hero-cta)").count(), 0, "one filled call to action only");
    assert.ok(!/Ticket|API-Route/u.test(await page.locator("#hero").innerText()), "no ticket or API explanation on entry");
    assert.match(await page.locator("#account-chip .chip-status").innerText(), /Verbunden/u, "empty gallery still shows connected chip");

    // Server unreachable must be a global hint with retry, never a fake logout.
    await page.route("**/api/v1/operator", (route) => route.abort());
    await page.reload();
    await page.locator("#account-chip.unknown").waitFor();
    await page.locator("#global-hint:not(.hidden)").waitFor();
    assert.match(await page.locator("#account-chip").innerText(), /Kontostatus unbekannt/u);
    assert.match(await page.locator("#global-hint").innerText(), /Erneut versuchen/u);
    await page.unroute("**/api/v1/operator");
  } finally {
    await emptyServer.close();
    emptyFixture.close();
  }
}

const executablePath = process.env["IGPLAN_CHROMIUM"];
const browser = await chromium.launch(
  executablePath === undefined ? { channel: "chrome" } : { executablePath },
);
try {
  await main(browser);
} finally {
  await browser.close();
}
