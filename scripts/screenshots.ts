/**
 * UI screenshots for docs/assets, captured from a fully synthetic fixture world.
 *
 * Usage:
 *   IGPLAN_CHROMIUM=/path/to/chrome pnpm screenshots
 *
 * Without IGPLAN_CHROMIUM the installed Google Chrome channel is used (Mac).
 * Ids and timestamps are fixed, images are drawn by the browser itself and
 * there is no private data. One caveat: the ideas panel is computed against
 * the wall clock, so its text in the archive capture changes with the date.
 * This capture is a review artifact, not a CI gate.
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
  { id: "as_000000000002", classification: "yellow", width: 1080, height: 1350, altText: "Gruppe bei der Arbeit am Pressentisch – drei Personen im Bild, gelb markiert für die Sichtprüfung", label: "Team", from: "#f3e2c7", to: "#c9a86a", drafts: ["dr_carousel"] },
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
  repo.upsertLink({ kind: "photo_media", articleId: "art_jub", assetId: "as_000000000001", mediaId: "ig_1001", status: "confirmed", evidence: "visual", evidenceLevel: 3 });
  repo.upsertLink({ kind: "photo_media", articleId: "art_jub", assetId: "as_000000000002", mediaId: "ig_1003", status: "confirmed", evidence: "visual", evidenceLevel: 3 });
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

async function shoot(page: Page, name: string): Promise<void> {
  await page.screenshot({ path: join(OUT, name), fullPage: true });
  // Text evidence of what the pixels show: the capture fails on wrong state.
  const summary = await page.evaluate(
    "(() => { const text = (s) => document.querySelector(s)?.textContent?.trim() ?? ''; return {" +
      "title: text('#draft-title')," +
      "gallery: document.querySelectorAll('#draft-gallery .gallery-card').length," +
      "tiles: document.querySelectorAll('#lighttable .lt-tile').length," +
      "warnings: document.querySelectorAll('#draft-editor .warn').length," +
      "inspector: document.querySelectorAll('#inspector .comment').length," +
      "people: document.querySelectorAll('#inspector .tag').length," +
      "review: text('.review-head strong')," +
      "riskZones: document.querySelectorAll('.risk-zone').length," +
      "grid: document.querySelectorAll('.grid-3 .grid-cell').length," +
      "actions: document.querySelectorAll('#action-content .action').length," +
      "ideas: document.querySelectorAll('#ideas .idea-card').length," +
      "coverage: document.querySelectorAll('#coverage-table tbody tr').length," +
      "decisions: document.querySelectorAll('#decision-list .decision-row').length," +
      "staleDecisions: document.querySelectorAll('#decision-list .decision-row.stale').length," +
      "suggestions: document.querySelectorAll('#inspector .suggestion').length," +
      "preview: document.querySelectorAll('.preview-badge').length," +
      "series: document.querySelectorAll('#series-grid .series-card').length," +
      "seriesThumbs: document.querySelectorAll('#series-grid .series-thumb img').length," +
      "sheet: document.querySelector('#approval-sheet').classList.contains('hidden') ? 0 : 1," +
      "sheetMedia: document.querySelectorAll('#sheet-content .sheet-tile').length," +
      "sheetIssues: document.querySelectorAll('#sheet-content .sheet-issues li').length," +
      "sheetAlts: document.querySelectorAll('#sheet-content .sheet-alt').length," +
      "reasonDe: (document.querySelector('#series-grid')?.textContent || '').includes('Kein Treffer im geprüften Bereich') ? 1 : 0," +
      "accountChip: text('#account-chip .chip-name')," +
      "chipStatus: text('#account-chip .chip-status')," +
      "accountTags: document.querySelectorAll('.account-tag').length," +
      "agentPanel: document.querySelector('#agent-sheet').classList.contains('hidden') ? 0 : 1," +
      "emptyState: document.querySelectorAll('.gallery-empty strong').length," +
      "globalHint: document.querySelector('#global-hint').classList.contains('hidden') ? 0 : 1," +
      "hero: text('#hero h2')," +
      "cta: text('#hero .hero-cta')," +
      "collapsedGallery: document.querySelector('#gallery-section')?.classList.contains('hidden-way') ? 1 : 0," +
      "contactSheet: document.querySelectorAll('.contact-sheet').length," +
      "decisionPriority: document.querySelectorAll('.decision-priority').length," +
      "decisionThumbs: document.querySelectorAll('#decision-list .decision-thumb').length," +
      "}; })()",
  );
  process.stdout.write(`captured ${name} ${JSON.stringify(summary)}\n`);
}

async function capture(page: Page, baseUrl: string): Promise<void> {
  await page.setViewportSize({ width: 1440, height: 960 });
  await page.goto(baseUrl);
  // Full-page capture draws sticky elements at the viewport seam. The live UI
  // keeps them sticky; review artifacts show the natural document flow instead.
  await page.addStyleTag({ content: ".topbar, .account-panel, .global-hint, .decision-panel, .operator-panel, .action-bar { position: static !important; }" +
    " .decision-panel, .account-panel { max-height: none !important; overflow: visible !important; }" });
  await page.waitForFunction("document.querySelector('#account-chip .chip-status')?.textContent?.includes('Verbunden')");
  const chipText = await page.locator("#account-chip").innerText();
  assert.match(chipText, /@atelier_beispiel/u, "chip must show the connected account");
  assert.match(chipText, /Verbunden/u, "chip status needs text, not color alone");
  process.stdout.write("account chip verified\n");

  await page.locator("#draft-gallery .gallery-card").first().waitFor();
  await shoot(page, "01-galerie.png");
  assert.match(await page.locator("#draft-gallery .gallery-card .account-tag").first().innerText(), /@/u, "gallery card shows target account");
  assert.match(await page.locator("#hero h2").innerText(), /\w/u, "hero shows a working title");
  assert.match(await page.locator("#hero .hero-cta").innerText(), /Weiterarbeiten/u, "hero has a single clear main action");

  await page.locator("#account-chip").click();
  await page.locator("#account-panel:not(.hidden) .account-detail").first().waitFor();
  const accountDetails = await page.locator("#account-panel").innerText();
  assert.match(accountDetails, /igplan accounts refresh/u);
  assert.match(accountDetails, /igplan accounts disconnect/u);
  assert.match(accountDetails, /Login:/u);
  process.stdout.write("account detail verified\n");
  await page.locator("#account-chip").click();

  await page.locator('#hero [data-draft="dr_carousel"]').click();
  await page.locator("#draft-title").waitFor();
  await waitForImage(page);
  await page.locator('#lighttable .lt-tile[data-asset="as_000000000002"]').click();
  await page.evaluate("window.scrollTo(0, 0)");
  await shoot(page, "02-leuchttisch.png");
  assert.match(await page.locator("#draft-editor .editor-top .account-tag").innerText(), /@/u, "image stage shows target account");
  assert.equal(await page.locator("#gallery-section").getAttribute("class"), "gallery-section hidden-way", "gallery collapses after opening a draft");
  assert.match(await page.locator("#inspector .check-question").innerText(), /Prüffrage/u, "check question comes first in inspector");

  await page.locator("#mode-post").click();
  await page.locator(".review-panel .phone.feed").waitFor();
  await waitForImage(page, ".media-stage img");
  await shoot(page, "03-pruefmodus-beitrag.png");

  // Exercise the light table (API reorder + undo) without another screenshot.
  const orderNow = () => page.evaluate(
    "Array.from(document.querySelectorAll('#lighttable .lt-tile')).map((tile) => tile.dataset.asset).join(',')",
  );
  assert.equal(await orderNow(), "as_000000000001,as_000000000002,as_000000000003");
  await page.locator('#lighttable .lt-tile[data-asset="as_000000000002"] [data-op="down"]').click();
  await page.waitForFunction("document.querySelectorAll('#lighttable .lt-tile')[1]?.dataset.asset === 'as_000000000003'");
  await page.locator("#undo-btn").click();
  await page.waitForFunction("document.querySelectorAll('#lighttable .lt-tile')[1]?.dataset.asset === 'as_000000000002'");
  process.stdout.write("reorder + undo verified\n");

  await page.locator('.draft-switcher [data-draft="dr_story"]').click();
  await page.locator("#mode-post").click();
  await page.locator(".review-panel .phone.story").waitFor();
  await page.locator("#risk-toggle").check();
  await waitForImage(page, ".story-frame img");
  await shoot(page, "04-story-risikozonen.png");
  const storyBox = await page.locator(".story-frame").boundingBox();
  assert.ok(storyBox && Math.abs(storyBox.width / storyBox.height - 9 / 16) < 0.01, "story frame must be 9:16");
  process.stdout.write("story 9:16 verified\n");

  await page.locator('.draft-switcher [data-draft="dr_green"]').click();
  await page.locator("#mode-image").click();
  await waitForImage(page, "#zoom-image");
  await page.locator('.zoom-wrap[data-fit="done"]').waitFor();
  await shoot(page, "05-bildpruefung.png");

  await page.locator("#mode-profile").click();
  await page.locator(".grid-3 .grid-cell").first().waitFor();
  await shoot(page, "06-profilraster.png");
  assert.match(await page.locator(".review-head").innerText(), /Bildübersicht/u, "grid must not claim to be a profile of separate posts");
  assert.match(await page.locator("#mode-profile").innerText(), /Übersicht/u, "mode must be named honestly");
  process.stdout.write("image overview labelled\n");

  await page.locator("#tab-archive").click();
  await page.locator("#ideas .idea-card").first().waitFor();
  assert.equal(await page.locator("#coverage-detail").getAttribute("class"), "hidden", "detail table stays collapsed by default");
  await shoot(page, "07-archiv.png");
  assert.ok((await page.locator("#ideas .contact-sheet").count()) > 0, "ideas show available photos as a contact sheet");
  process.stdout.write("contact sheet verified\n");

  await page.locator("#decision-toggle").click();
  await page.locator("#decision-list .decision-row").first().waitFor();
  await shoot(page, "08-entscheidungen.png");
  assert.equal(await page.locator("#decision-list .decision-priority").count(), 2, "blockers and optional suggestions are separated");
  assert.ok((await page.locator("#decision-list .decision-thumb").count()) > 0, "affected images appear as thumbnails");
  const order = await page.locator("#decision-list .decision-row").evaluateAll((nodes) => nodes.map((node) => node.className));
  assert.match(order[0], /sight|conflict|person/u, "real blockers come first");
  process.stdout.write("decision priority verified\n");

  // A decision entry jumps to its draft and the matching inspector/mode.
  await page.locator('[data-decision^="sight:"]').first().click();
  await page.waitForFunction(
    "document.querySelector('#inspector .insp-tabs button.active')?.dataset.tab === 'image' && !!document.querySelector('#zoom-image')",
  );
  process.stdout.write("decision jump verified\n");

  await page.locator("#decision-toggle").click();
  await page.locator("#tab-drafts").click();
  await page.locator('.draft-switcher [data-draft="dr_carousel"]').click();
  await page.locator('#inspector [data-tab="suggestions"]').click();
  await page.locator("#inspector .suggestion").first().waitFor();
  await page.locator('[data-preview-suggestion="sg_demo01"]').click();
  await page.locator(".preview-badge").waitFor();
  await shoot(page, "09-vorschlag-vorschau.png");
  assert.equal(await page.locator("#inspector .mini-preview").count(), 0, "proposed caption is not repeated three times");
  process.stdout.write("suggestion comparison verified\n");

  // Wave 4: series cards with local previews and combinable status filters.
  await page.locator("#tab-archive").click();
  await page.locator("#series-grid .series-card").first().waitFor();
  await shoot(page, "10-archiv-serien.png");
  assert.match(await page.locator("#series-grid").innerText(), /Kein Treffer im geprüften Bereich/u, "coverage reason must be German");
  process.stdout.write("archive reason translated\n");
  await page.locator("#series-filter").selectOption("unclear");
  await page.waitForFunction("document.querySelectorAll('#series-grid .series-card').length === 1");
  process.stdout.write("series filter verified\n");
  await page.locator("#series-filter").selectOption("all");

  // Wave 5: the read-only release copy is reachable even with open points and
  // names them; the approved-terminal-only note stays visible. No release button.
  await page.locator("#tab-drafts").click();
  await page.locator('.draft-switcher [data-draft="dr_carousel"]').click();
  await page.locator("#draft-title").waitFor();
  await page.locator("#sheet-open").click();
  await page.locator("#sheet-content .sheet-issues li").first().waitFor();
  await shoot(page, "11-freigabeabzug.png");
  assert.match(await page.locator("#sheet-content .sheet-account .account-tag").innerText(), /@/u, "release sheet shows target account prominently");
  assert.match(await page.locator("#sheet-content .sheet-tile.yellow .sheet-alt").innerText(), /drei Personen im Bild/u, "yellow alt text must be fully visible");
  assert.equal(await page.locator("#sheet-content button").count(), 1, "sheet has only a close control, no release button");
  assert.match(await page.locator("#sheet-content .sheet-issues strong").innerText(), /Offene Risiken/u);
  assert.equal(await page.locator("#sheet-content .sheet-meta").count(), 1, "technical metadata follows the visual copy");
  process.stdout.write("release sheet alt texts verified\n");
  await page.locator("#sheet-close").click();

  // The action bar's green "Freigabe vorbereiten" step opens the same sheet on a
  // draft without open points.
  await page.locator('.draft-switcher [data-draft="dr_story"]').click();
  await page.locator("#action-content [data-action=\"approve\"]").click();
  await page.locator("#sheet-content .sheet-caption").waitFor();
  assert.equal(await page.locator("#sheet-content .sheet-issues").count(), 0);
  process.stdout.write("release sheet path verified\n");
  await page.locator("#sheet-close").click();

  // Everywhere-reachable agent panel: setup text is complete, examples are
  // executable with the agent's real capabilities (no draft creation).
  await page.locator("#agent-toggle").click();
  await page.locator("#agent-content .prompt-card").first().waitFor();
  await shoot(page, "12-konto-agent.png");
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
  await page.locator("#agent-close").click();
  process.stdout.write("agent panel verified\n");

  await page.locator("#back-to-gallery").click();
  await page.locator("#gallery-section:not(.hidden-way)").waitFor();
  await page.locator("#hero .hero-cta").waitFor();
  process.stdout.write("back to gallery verified\n");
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

  const emptyFixture = seedEmpty();
  const emptyServer = await startAppServer({ config: emptyFixture.config, repo: emptyFixture.repo, sessionToken: SESSION });
  try {
    await page.goto(emptyServer.url);
    await page.addStyleTag({ content: ".topbar, .account-panel, .global-hint, .decision-panel, .operator-panel, .action-bar { position: static !important; }" });
    await page.locator("#draft-gallery .gallery-empty strong").waitFor();
    await shoot(page, "13-leere-galerie.png");
    assert.match(await page.locator("#draft-gallery .gallery-empty").innerText(), /Noch keine Entwürfe/u);
    assert.equal(await page.locator("#draft-gallery .gallery-card").count(), 0);
    assert.match(await page.locator("#hero h2").innerText(), /Welche Geschichte möchtest du erzählen/u);
    assert.match(await page.locator("#hero .hero-cta").innerText(), /Bildserie im Archiv finden/u);
    assert.equal(await page.locator("#hero .btn:not(.hero-cta)").count(), 0, "one filled call to action only");
    assert.ok(!/Ticket|API-Route/u.test(await page.locator("#hero").innerText()), "no ticket or API explanation on entry");
    process.stdout.write("empty entry verified\n");
    assert.match(await page.locator("#account-chip .chip-status").innerText(), /Verbunden/u, "empty gallery still shows connected chip");
    process.stdout.write("empty gallery verified\n");

    // Server unreachable must be a global hint with retry, never a fake logout.
    await page.route("**/api/v1/operator", (route) => route.abort());
    await page.reload();
    await page.locator("#account-chip.unknown").waitFor();
    await page.locator("#global-hint:not(.hidden)").waitFor();
    assert.match(await page.locator("#account-chip").innerText(), /Kontostatus unbekannt/u);
    assert.match(await page.locator("#global-hint").innerText(), /Erneut versuchen/u);
    process.stdout.write("server unreachable state verified\n");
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
