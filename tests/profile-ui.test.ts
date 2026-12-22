import { strict as assert } from "node:assert";
import { test } from "node:test";
import type { DeliveryEntry } from "../src/approval/delivery.ts";
import { PROFILE } from "../src/app/ui-script-profile.ts";
import { PROFILE_GRID } from "../src/app/ui-script-profile-grid.ts";
import { PROFILE_STYLES } from "../src/app/ui-styles-profile.ts";
import { STYLES } from "../src/app/ui-styles.ts";

interface SandboxDialog {
  order: string[];
  anchorId: string;
  slots: { days: number[]; time: string }[];
  preview: string[];
  manualTime: string;
  error: string | null;
  saving: boolean;
  slotTimes?: string | null;
  position?: string | number | null;
}

interface SandboxCompose {
  assetIds: string[];
  format: string;
  time: string;
  accountId: string;
  error: string | null;
  creating: boolean;
  createdId?: string;
  createdRevision?: number;
}

interface SandboxState {
  operator: { accounts: { id: string; username: string }[]; delivery: DeliveryEntry[] } | null;
  drafts: { id: string; revision: number }[];
  draft: { id: string; revision: number } | null;
  archiveLinks: unknown[];
  sheetOpen: boolean;
  profile: {
    account: string;
    dialog: SandboxDialog | null;
    compose: SandboxCompose | null;
    insights: { available: boolean; reason?: string; hours: unknown[]; best: number[] } | null;
    insightsLoaded: boolean;
    insightsLoading: boolean;
    lastRefresh: number;
  };
}

interface SandboxApi {
  profileCell: (entry: DeliveryEntry) => string;
  profilePosts: () => DeliveryEntry[];
  profileStories: () => DeliveryEntry[];
  renderProfile: () => void;
  allocateSlots: (start: string, slots: unknown, count: number) => string[];
  slotsLabel: (slots: unknown) => string;
  normalizeSlots: (slots: unknown) => { days: number[]; time: string }[];
  slotsFromHours: (hours: number[]) => { days: number[]; time: string }[];
  applyScheduleChanges: (changes: { id: string; scheduleLocal: string }[], slots: unknown) => Promise<void>;
  futureProfileEntries: () => DeliveryEntry[];
  closeProfileDialog: () => void;
  moveAnchorToPosition: (position: number) => void;
  createFromProfile: () => Promise<void>;
  useInsightSlots: () => void;
  beginReschedule: (anchorId: string, targetId: string | null) => void;
  openCompose: () => void;
  escapeDialog: (event: { key: string; preventDefault: () => void }) => boolean;
  draggableTile: (node: unknown) => unknown;
  trapDialogFocus: (event: { key: string; shiftKey: boolean; preventDefault: () => void }) => boolean;
  keepDialogFocus: (event: { target: unknown }) => void;
  PROFILE_STATES: Record<string, { symbol: string; text: string; tone: string }>;
}

const escapeHtml = (value: unknown): string =>
  String(value ?? "").replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char] ?? char);

function entry(patch: Partial<DeliveryEntry> = {}): DeliveryEntry {
  return {
    draftId: "dr_1", kind: "post", format: "feed", accountId: "acc", state: "scheduled",
    scheduledUtc: "2099-01-02T10:00:00.000Z", dueAt: null, publishedAt: null,
    thumbnailAssetId: "as_1", mediaId: null, title: "Beitrag A", ...patch,
  };
}

function sandbox(overrides: Record<string, unknown> = {}): SandboxApi & { host: { innerHTML: string }; state: SandboxState } {
  const host = { innerHTML: "" };
  const documentStub = {
    hidden: false,
    addEventListener: () => {},
    querySelector: (selector: string) => (selector === "#profile-content" ? host : null),
    querySelectorAll: () => [],
  };
  const state: SandboxState = {
    operator: { accounts: [], delivery: [] },
    drafts: [],
    draft: null,
    archiveLinks: [],
    sheetOpen: false,
    profile: {
      account: "all", dialog: null, compose: null,
      insights: { available: false, reason: "not_configured", hours: [], best: [] },
      insightsLoaded: true, insightsLoading: false, lastRefresh: 0,
    },
  };
  const base: Record<string, unknown> = {
    state,
    esc: escapeHtml,
    label: (map: Record<string, string>, value: string) => map[value] ?? String(value ?? ""),
    LABELS: { format: { feed: "Feed", story: "Story", carousel: "Karussell", reel: "Reel" } },
    fmtDateTime: (iso: string) => "DT:" + iso,
    previewUrl: (assetId: string) => "/api/v1/media/" + assetId + "/preview",
    accountById: (id: string | null) => state.operator?.accounts.find((account) => account.id === id) ?? null,
    canEdit: true,
    $: (selector: string) => documentStub.querySelector(selector),
    $$: () => [],
    document: documentStub,
    window: { addEventListener: () => {} },
    localStorage: { getItem: () => null, setItem: () => {} },
    api: async () => ({}),
    loadOperator: async () => {},
    loadDrafts: async () => {},
    reloadDraft: async () => {},
    openDraft: async () => {},
    renderProfile: () => {},
    renderEditor: () => {},
    switchView: () => {},
    availableAssetIds: () => [],
    toast: () => {},
    setStatus: () => {},
  };
  const merged = { ...base, ...overrides };
  const names = Object.keys(merged);
  const factory = new Function(
    ...names,
    PROFILE + PROFILE_GRID + `; return { profileCell, profilePosts, profileStories, renderProfile, allocateSlots,
      slotsLabel, normalizeSlots, slotsFromHours, applyScheduleChanges, futureProfileEntries,
      closeProfileDialog, moveAnchorToPosition, createFromProfile, PROFILE_STATES,
      useInsightSlots, beginReschedule, openCompose, escapeDialog, draggableTile, trapDialogFocus,
      keepDialogFocus };`,
  ) as (...args: unknown[]) => SandboxApi;
  return { ...factory(...Object.values(merged)), host, state };
}

test("profile grid and story preview use 1:1 center crop and 9:16 stories", () => {
  assert.match(STYLES, /\.grid-cell \{[^}]*aspect-ratio: 1/u);
  assert.match(STYLES, /\.grid-cell img \{[^}]*object-fit: cover/u);
  assert.match(STYLES, /\.story-frame \{[^}]*aspect-ratio: 9 \/ 16/u);
  assert.match(PROFILE_STYLES, /\.profile-cell \{[^}]*aspect-ratio: 1/u);
  assert.match(PROFILE_STYLES, /\.profile-thumb img \{[^}]*object-fit: cover/u);
  // Stories keep the ring but show the true 9:16 format, height-capped.
  assert.match(PROFILE_STYLES, /\.story-ring-9x16 \{[^}]*aspect-ratio: 9 \/ 16/u);
  assert.match(PROFILE_STYLES, /\.story-ring-9x16 \{[^}]*height: 144px/u);
  assert.match(PROFILE_STYLES, /\.story-ring-9x16 \.profile-thumb img \{[^}]*object-fit: cover/u);
});

test("every delivery badge has a symbol and a text, never colour alone", () => {
  const box = sandbox();
  const states = Object.entries(box.PROFILE_STATES);
  assert.ok(states.length >= 10);
  for (const [state, meta] of states) {
    assert.ok(meta.symbol.length > 0, state + " needs a symbol");
    assert.ok(meta.text.length > 0, state + " needs a text");
    assert.ok(meta.tone.length > 0, state + " needs a tone");
  }
});

test("the profile grid renders planned posts with badge, day and time, stories separately", () => {
  const box = sandbox();
  box.state.operator = {
    accounts: [{ id: "acc", username: "tester" }, { id: "acc2", username: "second" }],
    delivery: [
      entry(),
      entry({
        draftId: "dr_story", kind: "story", format: "story", state: "planned",
        scheduledUtc: "2099-01-03T09:00:00.000Z", title: "Story A",
      }),
    ],
  };
  box.renderProfile();
  const html = box.host.innerHTML;
  assert.match(html, /class="grid-3 profile-grid"/u);
  assert.match(html, /grid-cell profile-cell/u);
  assert.match(html, /data-profile-draft="dr_1"/u);
  assert.match(html, /profile-badge[^>]*>.*terminiert/u);
  assert.match(html, /DT:2099-01-02T10:00:00.000Z/u);
  assert.match(html, /data-profile-account="all"/u);
  assert.match(html, /data-profile-account="acc2"/u);
  assert.match(html, /class="story-list"/u);
  assert.match(html, /story-ring story-ring-9x16/u);
  assert.equal(box.profilePosts().length, 1);
  assert.equal(box.profileStories().length, 1);
});

test("the account filter narrows grid and story list", () => {
  const box = sandbox();
  box.state.operator = {
    accounts: [{ id: "acc", username: "tester" }, { id: "acc2", username: "second" }],
    delivery: [entry(), entry({ draftId: "dr_2", accountId: "acc2", title: "B" })],
  };
  box.state.profile.account = "acc2";
  assert.deepEqual(box.profilePosts().map((item) => item.draftId), ["dr_2"]);
});

test("honest empty states and the Insights fallback instead of invented times", () => {
  const box = sandbox();
  box.renderProfile();
  assert.match(box.host.innerHTML, /Noch nichts eingeplant/u);
  assert.match(box.host.innerHTML, /Noch keine Stories eingeplant/u);
  assert.match(box.host.innerHTML, /neutrale Slots/u);
  assert.match(box.host.innerHTML, /Keine erfundenen Zeiten/u);

  box.state.profile.insights = { available: false, reason: "graph_error", hours: [], best: [] };
  box.renderProfile();
  assert.match(box.host.innerHTML, /nicht abrufbar \(Berechtigung oder Verbindung\)/u);
});

test("slots skip past times, honour weekdays and never mutate the input", () => {
  const box = sandbox();
  const slots = [{ days: [1, 2, 3, 4, 5], time: "11:30" }];
  const frozen = JSON.stringify(slots);
  const result = box.allocateSlots("2026-12-18T12:00", slots, 5);
  assert.equal(result.length, 5);
  for (const stamp of result) {
    assert.equal(stamp.slice(11), "11:30");
    const day = new Date(stamp).getDay();
    assert.ok(day >= 1 && day <= 5, stamp + " must be a weekday");
  }
  assert.ok(result.every((stamp, index) => index === 0 || stamp > result[index - 1]!));
  assert.ok(result[0]! > "2026-12-18T12:00");
  assert.equal(JSON.stringify(slots), frozen);
  assert.deepEqual(box.allocateSlots("2026-12-18T12:00", slots, 0), []);
  assert.equal(box.normalizeSlots([{ days: [], time: "25:99" }]).length, 3);
  const fromHours = box.slotsFromHours([18, 19]);
  assert.deepEqual(fromHours.map((slot) => slot.time), ["18:00", "19:00"]);
  assert.match(box.slotsLabel([{ days: [1, 2, 3, 4, 5], time: "11:30" }]), /Mo–Fr 11:30/u);
});

test("only future planned entries are reschedulable", () => {
  const box = sandbox();
  box.state.operator = {
    accounts: [],
    delivery: [
      entry({ draftId: "future", scheduledUtc: "2099-01-02T10:00:00.000Z" }),
      entry({ draftId: "past", scheduledUtc: "2020-01-02T10:00:00.000Z" }),
      entry({ draftId: "done", state: "published", scheduledUtc: "2099-01-02T10:00:00.000Z" }),
      entry({ draftId: "untimed", scheduledUtc: null }),
      // A running publish already uses its signed approval: reordering would
      // only take effect on the next run.
      entry({ draftId: "running", state: "publishing", scheduledUtc: "2099-01-02T10:00:00.000Z" }),
    ],
  };
  assert.deepEqual(box.futureProfileEntries().map((item) => item.draftId), ["future"]);

  // The tile offers neither drag nor the ◷ reschedule button while publishing.
  const publishing = box.profileCell(entry({ state: "publishing" }));
  assert.doesNotMatch(publishing, /draggable="true"/u);
  assert.doesNotMatch(publishing, /data-reschedule=/u);
  assert.match(box.profileCell(entry()), /draggable="true"/u);
});

test("after a schedule change the open draft, the list and the operator projection reload", async () => {
  const calls: { path: string; options: { method?: string; headers?: Record<string, string>; body?: string } }[] = [];
  const reloads = { drafts: 0, operator: [] as unknown[], draft: 0 };
  const box = sandbox({
    api: async (path: string, options: { method?: string; headers?: Record<string, string>; body?: string }) => {
      calls.push({ path, options });
      return {};
    },
    loadDrafts: async () => { reloads.drafts += 1; },
    loadOperator: async (force: unknown) => { reloads.operator.push(force); },
    reloadDraft: async () => { reloads.draft += 1; },
  });
  box.state.drafts = [{ id: "dr_1", revision: 3 }];
  await box.applyScheduleChanges([{ id: "dr_1", scheduleLocal: "2099-01-02T18:30" }], [{ days: [1], time: "18:30" }]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.path, "/api/v1/drafts/dr_1");
  assert.equal(calls[0]!.options.method, "PATCH");
  assert.equal(calls[0]!.options.headers?.["if-match"], '"3"');
  assert.deepEqual(JSON.parse(calls[0]!.options.body ?? "{}"), { scheduleLocal: "2099-01-02T18:30" });
  assert.equal(reloads.drafts, 1);
  assert.deepEqual(reloads.operator, [true]);

  // An open draft is reloaded too: its revision changed on the server.
  box.state.draft = { id: "dr_1", revision: 3 };
  await box.applyScheduleChanges([{ id: "dr_1", scheduleLocal: "2099-01-03T18:30" }], null);
  assert.equal(reloads.draft, 1);
});

test("a failed schedule change still reloads the truth and reports the error", async () => {
  const statuses: string[] = [];
  const reloads: number[] = [];
  const box = sandbox({
    api: async () => { throw new Error("conflict: draft revision is stale"); },
    loadDrafts: async () => { reloads.push(1); },
    loadOperator: async () => { reloads.push(2); },
    setStatus: (text: string) => { statuses.push(text); },
  });
  box.state.drafts = [{ id: "dr_1", revision: 3 }];
  await box.applyScheduleChanges([{ id: "dr_1", scheduleLocal: "2099-01-02T18:30" }], null);
  assert.deepEqual(reloads, [1, 2]);
  assert.match(statuses[0] ?? "", /Termin nicht gespeichert/u);
});

test("hostile account names and titles are escaped, never markup", () => {
  const box = sandbox();
  box.state.operator = {
    accounts: [
      { id: "acc", username: '<img src=x onerror=alert(1)>' },
      { id: "acc2", username: '"><script>alert(2)</script>' },
    ],
    delivery: [entry({ title: '<script>alert(3)</script>' })],
  };
  box.renderProfile();
  const html = box.host.innerHTML;
  assert.equal(html.includes("<script>"), false);
  assert.equal(html.includes("<img src=x"), false);
  assert.ok(html.includes("&lt;script&gt;"));
  assert.ok(html.includes("&lt;img src=x onerror=alert(1)&gt;"));
});

test("a scheduled entry without a time is planned, not terminable", () => {
  const box = sandbox();
  const untimed = box.profileCell(entry({ state: "scheduled", scheduledUtc: null }));
  assert.match(untimed, /geplant/u);
  assert.equal(untimed.includes("terminiert"), false);
  assert.equal(untimed.includes("data-reschedule"), false);

  const future = box.profileCell(entry());
  assert.match(future, /terminiert/u);
  assert.match(future, /data-reschedule="dr_1"/u);
});

test("the reschedule dialog is modal, reorders by position and returns focus", () => {
  const focused: unknown[] = [];
  const box = sandbox({
    $$: (selector: string) => selector === "[data-reschedule]" ? [{
      dataset: { reschedule: "dr_1" },
      focus: (options: unknown) => { focused.push(options); },
    }] : [],
  });
  box.state.profile.dialog = {
    order: ["dr_1", "dr_2"], anchorId: "dr_1", slots: [{ days: [1], time: "11:30" }],
    preview: ["a", "b"], manualTime: "", error: null, saving: false,
  };
  box.renderProfile();
  const html = box.host.innerHTML;
  assert.match(html, /aria-modal="true"/u);
  assert.match(html, /id="slot-position"/u);
  assert.match(html, /data-slot-move/u);

  box.moveAnchorToPosition(2);
  assert.deepEqual(box.state.profile.dialog?.order, ["dr_2", "dr_1"]);
  box.closeProfileDialog();
  assert.equal(box.state.profile.dialog, null);
  assert.equal(focused.length, 1);
});

test("a re-render keeps typed form values", () => {
  const host = { innerHTML: "" };
  const fields: Record<string, { value: string }> = {
    "#slot-times": { value: "09:15" },
    "#slot-manual-time": { value: "2099-01-02T09:15" },
    "#slot-position": { value: "2" },
    "#profile-compose-time": { value: "2099-01-03T10:00" },
    "#profile-compose-format": { value: "story" },
    "#profile-compose-account": { value: "acc2" },
  };
  const box = sandbox({
    $: (selector: string) => (selector === "#profile-content" ? host : fields[selector] ?? null),
  });
  box.state.profile.dialog = {
    order: ["dr_1"], anchorId: "dr_1", slots: [{ days: [1], time: "11:30" }],
    preview: [], manualTime: "", error: null, saving: false,
  };
  box.state.profile.compose = { assetIds: [], format: "feed", time: "", accountId: "", error: null, creating: false };
  box.renderProfile();
  assert.equal(box.state.profile.dialog?.slotTimes, "09:15");
  assert.equal(box.state.profile.dialog?.manualTime, "2099-01-02T09:15");
  assert.equal(box.state.profile.dialog?.position, "2");
  assert.equal(box.state.profile.compose?.time, "2099-01-03T10:00");
  assert.equal(box.state.profile.compose?.format, "story");
  assert.equal(box.state.profile.compose?.accountId, "acc2");
});

test("a failed schedule PATCH never creates a second draft on retry", async () => {
  const calls: string[] = [];
  let failPatch = true;
  const box = sandbox({
    api: async (path: string, options: { method?: string } = {}) => {
      calls.push((options.method ?? "GET") + " " + path);
      if (options.method === "POST") return { id: "dr_new", revision: 1 };
      if (failPatch) { failPatch = false; throw new Error("Termin ungültig"); }
      return {};
    },
    loadDrafts: async () => {},
    loadOperator: async () => {},
    openDraft: async () => {},
  });
  box.state.profile.compose = {
    assetIds: ["as_1"], format: "feed", time: "2099-01-02T10:00", accountId: "", error: null, creating: false,
  };
  await box.createFromProfile();
  assert.match(box.state.profile.compose?.error ?? "", /Entwurf angelegt, Termin aber nicht gespeichert/u);
  await box.createFromProfile();
  assert.equal(calls.filter((call) => call.startsWith("POST")).length, 1);
  assert.equal(calls.filter((call) => call.startsWith("PATCH")).length, 2);
  assert.equal(box.state.profile.compose, null);
});

test("applying Insight slots wins over the stale time field", () => {
  const host = { innerHTML: "" };
  const stale = { value: "11:30" };
  const box = sandbox({
    $: (selector: string) => selector === "#profile-content" ? host : selector === "#slot-times" ? stale : null,
  });
  box.state.profile.dialog = {
    order: ["dr_1"], anchorId: "dr_1", slots: [{ days: [1], time: "11:30" }],
    preview: [], manualTime: "", error: null, saving: false, slotTimes: null,
  };
  box.state.profile.insights = { available: true, hours: [], best: [18] };
  box.useInsightSlots();
  assert.deepEqual(box.state.profile.dialog?.slots, [{ days: [1, 2, 3, 4, 5], time: "18:00" }]);
  assert.equal(box.state.profile.dialog?.slotTimes, null);
  assert.match(host.innerHTML, /id="slot-times" type="text" value="18:00"/u);
});

test("a dialog for another tile starts clean, not with the previous values", () => {
  const host = { innerHTML: "" };
  const stale: Record<string, { value: string }> = {
    "#slot-manual-time": { value: "2099-01-01T00:00" },
    "#slot-position": { value: "2" },
    "#slot-times": { value: "08:00" },
  };
  const box = sandbox({
    $: (selector: string) => selector === "#profile-content" ? host : stale[selector] ?? null,
  });
  box.state.operator = {
    accounts: [], delivery: [entry({ draftId: "dr_2", scheduledUtc: "2099-02-02T12:00:00.000Z" })],
  };
  box.state.profile.dialog = {
    order: ["dr_1"], anchorId: "dr_1", slots: [{ days: [1], time: "08:00" }], preview: [],
    manualTime: "2099-01-01T00:00", error: null, saving: false, slotTimes: "08:00", position: "2",
  };
  box.beginReschedule("dr_2", null);
  assert.equal(box.state.profile.dialog?.anchorId, "dr_2");
  assert.equal(box.state.profile.dialog?.slotTimes, null);
  assert.equal(box.state.profile.dialog?.position, null);
  assert.notEqual(box.state.profile.dialog?.manualTime, "2099-01-01T00:00");
});

test("Tab is trapped inside the modal dialog", () => {
  const focused: string[] = [];
  const first = { focus: () => { focused.push("first"); } };
  const last = { focus: () => { focused.push("last"); } };
  const node = { querySelectorAll: () => [first, last], contains: () => true };
  const documentStub = {
    hidden: false,
    addEventListener: () => {},
    activeElement: last,
    querySelector: (selector: string) => selector === ".profile-dialog" ? node : null,
    querySelectorAll: () => [],
  };
  const box = sandbox({ document: documentStub });
  box.state.profile.dialog = {
    order: ["dr_1"], anchorId: "dr_1", slots: [], preview: [], manualTime: "", error: null, saving: false,
  };
  let prevented = 0;
  const stop = () => { prevented += 1; };
  assert.equal(box.trapDialogFocus({ key: "Tab", shiftKey: false, preventDefault: stop }), true);
  assert.deepEqual(focused, ["first"]);
  documentStub.activeElement = first;
  assert.equal(box.trapDialogFocus({ key: "Tab", shiftKey: true, preventDefault: stop }), true);
  assert.deepEqual(focused, ["first", "last"]);
  assert.equal(prevented, 2);
});

test("the focus pull yields to the approval sheet and the compose form", () => {
  const focused: string[] = [];
  const node = { querySelectorAll: () => [], contains: () => false };
  const heading = { focus: () => { focused.push("heading"); } };
  const documentStub = {
    hidden: false,
    addEventListener: () => {},
    querySelector: (selector: string) => selector === ".profile-dialog" ? node : null,
    querySelectorAll: () => [],
  };
  const box = sandbox({
    document: documentStub,
    $: (selector: string) => selector === "#reschedule-heading" ? heading : null,
  });
  box.state.profile.dialog = {
    order: [], anchorId: "dr_1", slots: [], preview: [], manualTime: "", error: null, saving: false,
  };
  const target = { closest: () => null };
  box.state.sheetOpen = true;
  box.keepDialogFocus({ target });
  assert.deepEqual(focused, [], "the approval sheet owns focus");
  box.state.sheetOpen = false;
  box.state.profile.compose = {
    assetIds: [], format: "feed", time: "", accountId: "", error: null, creating: false,
  };
  box.keepDialogFocus({ target });
  assert.deepEqual(focused, [], "the compose form owns focus");
  box.state.profile.compose = null;
  box.keepDialogFocus({ target });
  assert.deepEqual(focused, ["heading"]);
});

test("the reschedule button is a sibling of the tile, never inside role=button", () => {
  const box = sandbox();
  const html = box.profileCell(entry());
  assert.match(html, /^<div class="profile-tile"><div class="grid-cell profile-cell[^>]*role="button"[^>]*>/u);
  assert.match(html, /<\/div><button class="cell-op" data-reschedule="dr_1"/u);
  assert.ok(html.indexOf("</div>") < html.indexOf("<button"));
});

test("opening compose closes the dialog and releases the focus trap", () => {
  const box = sandbox({ api: async () => ({ links: [] }) });
  box.state.profile.dialog = {
    order: ["dr_1"], anchorId: "dr_1", slots: [], preview: [], manualTime: "", error: null, saving: false,
  };
  box.openCompose();
  assert.equal(box.state.profile.dialog, null);
  assert.ok(box.state.profile.compose);

  // Even with both states set, the dialog is not topmost while compose is open.
  box.state.profile.dialog = {
    order: ["dr_1"], anchorId: "dr_1", slots: [], preview: [], manualTime: "", error: null, saving: false,
  };
  assert.equal(box.trapDialogFocus({ key: "Tab", shiftKey: false, preventDefault: () => {} }), false);
  // The approval sheet is a dialog of its own: Tab must not be trapped twice.
  box.state.profile.compose = null;
  box.state.sheetOpen = true;
  assert.equal(box.trapDialogFocus({ key: "Tab", shiftKey: false, preventDefault: () => {} }), false);
});

test("Escape only closes a dialog whose section is visible", () => {
  const hidden = { classList: { contains: (name: string) => name === "hidden" } };
  const box = sandbox({
    $: (selector: string) => selector === "#profile-section" ? hidden : null,
    $$: () => [],
  });
  box.state.profile.dialog = {
    order: ["dr_1"], anchorId: "dr_1", slots: [], preview: [], manualTime: "", error: null, saving: false,
  };
  let prevented = 0;
  assert.equal(box.escapeDialog({ key: "Escape", preventDefault: () => { prevented += 1; } }), false);
  assert.notEqual(box.state.profile.dialog, null);
  assert.equal(prevented, 0);

  const visible = sandbox({ $$: () => [] });
  visible.state.profile.dialog = {
    order: ["dr_1"], anchorId: "dr_1", slots: [], preview: [], manualTime: "", error: null, saving: false,
  };
  assert.equal(visible.escapeDialog({ key: "Escape", preventDefault: () => {} }), true);
  assert.equal(visible.state.profile.dialog, null);
});

test("the whole tile, including the ◷ corner, is a drop target", () => {
  const box = sandbox();
  const cell = { dataset: { profileDraft: "dr_1" } };
  const tile = {
    querySelector: (selector: string) => selector === ".profile-cell[draggable=true]" ? cell : null,
  };
  const button = { closest: (selector: string) => selector === ".profile-tile" ? tile : null };
  assert.equal(box.draggableTile(button), tile);
  assert.equal(box.draggableTile({ closest: () => null }), null);
});
