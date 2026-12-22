import { strict as assert } from "node:assert";
import { test } from "node:test";
import { entry, sandbox } from "./harness/profile-ui-sandbox.ts";

test("the upcoming timeline shows seven days and opens the draft on click", () => {
  const opened: string[] = [];
  const box = sandbox({ openDraft: async (id: string) => { opened.push(id); } });
  const soon = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();
  const later = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString();
  const past = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  box.state.operator = {
    accounts: [{ id: "acc", username: "tester" }],
    delivery: [
      entry({ draftId: "dr_soon", scheduledUtc: soon, title: "Bald" }),
      entry({ draftId: "dr_later", scheduledUtc: later, title: "Später" }),
      entry({ draftId: "dr_past", scheduledUtc: past, title: "Vorbei" }),
      // Terminal states with a future time are not "Demnächst".
      entry({ draftId: "dr_failed", state: "failed", scheduledUtc: later }),
      entry({ draftId: "dr_stopped", state: "stopped", scheduledUtc: later }),
    ],
  };
  assert.deepEqual(box.profileUpcoming().map((item) => item.draftId), ["dr_soon", "dr_later"]);
  const html = box.profileTimeline();
  assert.match(html, /Demnächst · nächste 7 Tage/u);
  assert.match(html, /<ol class="profile-timeline" role="list"/u);
  assert.match(html, /data-profile-draft="dr_soon"/u);
  assert.match(html, /data-profile-draft="dr_later"/u);
  assert.doesNotMatch(html, /dr_past/u);
  assert.doesNotMatch(html, /dr_failed/u);
  assert.doesNotMatch(html, /dr_stopped/u);
  // The accessible name carries the day; an empty day's dash is decorative.
  // "soon" is now+2h, so it can fall on today or tomorrow depending on the clock.
  assert.match(html, /aria-label="Bald (heute|morgen), [^"]*öffnen"/u);
  assert.match(html, /aria-label="Später am (Mo|Di|Mi|Do|Fr|Sa|So), [^"]*öffnen"/u);
  assert.match(html, /timeline-day-head">(Heute|Morgen), /u);
  assert.match(html, /aria-hidden="true">–</u);
  // Seven day columns, empty days included: deliberately not a month calendar.
  assert.equal((html.match(/class="timeline-day"/g) ?? []).length, 7);
  box.renderProfile();
  assert.match(box.host.innerHTML, /profile-timeline/u);
  // A real click on a timeline item opens the draft (the sandbox collects listeners).
  box.dispatch("click", {
    target: {
      closest: (selector: string) =>
        selector === "[data-profile-draft]" ? { dataset: { profileDraft: "dr_soon" } } : null,
    },
  });
  assert.deepEqual(opened, ["dr_soon"]);
});

test("the timeline window ends with the seventh local day, not an eighth", () => {
  const box = sandbox();
  const now = new Date();
  const end = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 7).getTime();
  box.state.operator = {
    accounts: [],
    delivery: [
      entry({ draftId: "inside", scheduledUtc: new Date(end - 1).toISOString() }),
      entry({ draftId: "outside", scheduledUtc: new Date(end + 1).toISOString() }),
    ],
  };
  assert.deepEqual(box.profileUpcoming().map((item) => item.draftId), ["inside"]);
});

test("format chips filter the profile and disappear with a single format", () => {
  const box = sandbox();
  box.state.operator = {
    accounts: [],
    delivery: [entry(), entry({ draftId: "dr_story", format: "story", kind: "story" })],
  };
  const chips = box.profileFormatChips();
  assert.match(chips, /aria-label="Format-Filter"/u);
  assert.match(chips, /data-profile-format="all"/u);
  assert.match(chips, /data-profile-format="feed"/u);
  assert.match(chips, /data-profile-format="story"/u);
  assert.match(chips, /aria-pressed="true"[^>]*>Alle Formate/u);
  box.state.profile.format = "story";
  assert.deepEqual(box.profilePosts().map((item) => item.draftId), []);
  assert.deepEqual(box.profileStories().map((item) => item.draftId), ["dr_story"]);
  box.state.operator.delivery = [entry()];
  // The active format disappeared from the data: its chip stays, so the
  // filter can still be reset instead of becoming a dead end.
  assert.match(box.profileFormatChips(), /data-profile-format="story"[^>]*aria-pressed="true"/u);
  assert.match(box.profileFormatChips(), /data-profile-format="all"/u);
  box.state.profile.format = "all";
  assert.equal(box.profileFormatChips(), "");
});

test("format chips are scoped to the selected account", () => {
  const box = sandbox();
  box.state.operator = {
    accounts: [{ id: "acc", username: "eins" }, { id: "acc2", username: "zwei" }],
    delivery: [
      entry({ draftId: "a", accountId: "acc", format: "feed" }),
      entry({ draftId: "b", accountId: "acc2", format: "story", kind: "story" }),
      entry({ draftId: "c", accountId: "acc2", format: "reel" }),
    ],
  };
  // Across all accounts every present format is offered.
  assert.match(box.profileFormatChips(), /data-profile-format="feed"/u);
  box.selectProfileAccount("acc2");
  const chips = box.profileFormatChips();
  // Another account's format would only lead to an empty grid.
  assert.doesNotMatch(chips, /data-profile-format="feed"/u);
  assert.match(chips, /data-profile-format="story"/u);
  assert.match(chips, /data-profile-format="reel"/u);
});

test("account chips use initials because the account projection carries no avatar", () => {
  const box = sandbox();
  const html = box.profileAccountChips([{ id: "acc", username: "tester" }, { id: "acc2", username: "zwei" }]);
  assert.match(html, /aria-label="Konto-Filter"/u);
  assert.match(html, /chip-initials[^>]*>TE/u);
  assert.match(html, /chip-initials[^>]*>ZW/u);
  assert.doesNotMatch(html, /<img/u);
  assert.equal(box.profileInitials("@tester"), "TE");
  // One account needs no filter.
  assert.equal(box.profileAccountChips([{ id: "acc", username: "tester" }]), "");
});

test("account chips go through avatarUrl() and ensureAvatar(), never the raw field", () => {
  const ensured: string[] = [];
  const box = sandbox({
    ensureAvatar: (account: { id: string }) => { ensured.push(account.id); },
    avatarUrl: (account: { avatarUrl?: string }) =>
      account.avatarUrl === "https://cdn.example/a.jpg" ? account.avatarUrl : "",
  });
  const html = box.profileAccountChips([
    { id: "acc", username: "tester", avatarUrl: "javascript:alert(1)" },
    { id: "acc2", username: "zwei", avatarUrl: "https://cdn.example/a.jpg" },
  ]);
  assert.doesNotMatch(html, /javascript:/u);
  assert.match(html, /src="https:\/\/cdn\.example\/a\.jpg"/u);
  assert.match(html, /chip-initials[^>]*>TE/u);
  assert.deepEqual(ensured, ["acc", "acc2"]);
});

test("the mini contact sheet shows four thumbnails plus the remainder", () => {
  const box = sandbox();
  const sheet = box.profileContactSheet(entry({ imageCount: 6, contactAssetIds: ["a", "b", "c", "d", "e"] }));
  assert.equal((sheet.match(/<img/g) ?? []).length, 4);
  assert.match(sheet, /\+2/u);
  assert.match(sheet, /\/api\/v1\/media\/a\/preview/u);
  assert.match(sheet, /aria-hidden="true"/u);
  assert.equal(box.profileContactSheet(entry({ imageCount: 1 })), "");
  // Archive entries keep their single cover: no extra on-demand thumbnail calls.
  const archive = box.profileContactSheet(entry({
    draftId: null, mediaId: "m1", thumbnailAssetId: null, imageCount: 3,
    contactAssetIds: [],
  }));
  assert.equal(archive, "");
  assert.match(
    box.profileCell(entry({ draftId: null, mediaId: "m1", thumbnailAssetId: null, imageCount: 3 })),
    /\/api\/v1\/archive\/media\/m1\/thumbnail/u,
  );
  assert.match(box.profileCell(entry({ imageCount: 3, contactAssetIds: ["a", "b", "c"] })), /profile-sheet/u);
});

test("the last-published strip links a permalink and falls back to series or media", () => {
  const box = sandbox();
  box.state.operator = {
    accounts: [{ id: "acc", username: "tester" }],
    delivery: [
      entry({ draftId: "p1", state: "published", publishedAt: "2026-12-02T11:00:00.000Z", permalink: "https://www.instagram.com/p/abc/", title: "Permalink" }),
      entry({ draftId: "p2", state: "published", publishedAt: "2026-12-01T11:00:00.000Z", seriesRef: "art_1", title: "Serie" }),
      entry({ draftId: "p3", state: "published", publishedAt: "2026-11-30T11:00:00.000Z", title: "Ohne Bezug" }),
      entry({ draftId: null, mediaId: "17900000000000001", state: "published", publishedAt: "2026-11-29T11:00:00.000Z", thumbnailAssetId: null, title: "Archiv" }),
      entry({ draftId: "p4", state: "published", publishedAt: "2026-11-28T11:00:00.000Z", permalink: "https://www.facebook.com/page/posts/1", title: "Seite" }),
      entry({ draftId: "s", state: "scheduled", title: "Nicht veröffentlicht" }),
    ],
  };
  const html = box.profileLastPublished();
  assert.match(html, /Zuletzt veröffentlicht/u);
  assert.match(html, /<ol class="profile-published" role="list"/u);
  assert.match(html, /href="https:\/\/www\.instagram\.com\/p\/abc\/"/u);
  assert.match(html, /href="https:\/\/www\.facebook\.com\/page\/posts\/1"/u);
  assert.match(html, /rel="noopener noreferrer"/u);
  // Neutral label instead of claiming every stored permalink is Instagram.
  assert.doesNotMatch(html, /Auf Instagram ansehen/u);
  assert.match(html, /Beitrag ansehen/u);
  assert.match(html, /öffnet in neuem Tab/u);
  const names = [...html.matchAll(/aria-label="([^"]+)"/gu)].map((match) => match[1]!);
  assert.equal(names.length, 2);
  assert.equal(new Set(names).size, names.length, "links need distinguishable names");
  // WCAG 2.5.3: the visible label leads the accessible name.
  assert.ok(names.every((name) => name.startsWith("Beitrag ansehen: ")), names.join(" | "));
  assert.ok(names.every((name) => name.includes("öffnet in neuem Tab")), names.join(" | "));
  assert.match(html, /Serie: art_1/u);
  assert.match(html, /Archiv-Medium/u);
  assert.match(html, /kein Permalink gespeichert/u);
  assert.doesNotMatch(html, /Nicht veröffentlicht/u);
  // Newest first.
  assert.ok(html.indexOf("Permalink") < html.indexOf("Serie"));
});

test("account grouping is a client-side toggle and keeps every post", () => {
  const box = sandbox();
  box.state.operator = {
    accounts: [{ id: "acc", username: "tester" }, { id: "acc2", username: "zwei" }],
    delivery: [
      entry({ draftId: "a1" }),
      entry({ draftId: "b1", accountId: "acc2" }),
      entry({ draftId: "a2" }),
    ],
  };
  const flat = box.profileGridBody(box.profilePosts());
  assert.doesNotMatch(flat, /profile-group-head/u);
  box.state.profile.group = true;
  const grouped = box.profileGridBody(box.profilePosts());
  // The grid has no h2 above it: group headings must not skip a level.
  assert.match(grouped, /<h3 class="profile-group-head">@tester/u);
  assert.match(grouped, /<h3 class="profile-group-head">@zwei/u);
  assert.equal((grouped.match(/grid-cell profile-cell/g) ?? []).length, 3);
  // A selected account is already grouped; the toggle only adds headings for "all".
  box.state.profile.account = "acc2";
  assert.doesNotMatch(box.profileGridBody(box.profilePosts()), /profile-group-head/u);
  assert.match(box.profileGroupChip(box.state.operator.accounts), /data-profile-group/u);
  assert.match(box.profileGroupChip(box.state.operator.accounts), /aria-pressed="false"/u);
  // Selecting an account through the chip handler resets the grouping state.
  box.state.profile.account = "all";
  box.state.profile.group = true;
  box.selectProfileAccount("acc2");
  assert.equal(box.state.profile.group, false);
  assert.match(box.profileGroupChip(box.state.operator.accounts), /aria-pressed="false"/u);
});

test("grouping resets when the account list shrinks to one", () => {
  const box = sandbox();
  box.state.operator = {
    accounts: [{ id: "acc", username: "eins" }, { id: "acc2", username: "zwei" }],
    delivery: [entry({ draftId: "a", accountId: "acc" })],
  };
  box.state.profile.group = true;
  assert.match(box.profileAnnouncement(), /Nach Konto gruppiert/u);
  // The chip can no longer be shown: the live region must not claim grouping.
  box.state.operator = {
    accounts: [{ id: "acc", username: "eins" }],
    delivery: [entry({ draftId: "a", accountId: "acc" })],
  };
  box.renderProfile();
  assert.equal(box.state.profile.group, false);
  assert.doesNotMatch(box.profileAnnouncement(), /Nach Konto gruppiert/u);
  assert.match(box.profileAnnouncement(), /Alle Beiträge/u);
});

test("a re-render restores focus by data attribute and announces the result", () => {
  const focused: unknown[] = [];
  const target = { focus: (options: unknown) => { focused.push(options); } };
  const status = { textContent: "" };
  const host = {
    innerHTML: "",
    querySelector: (selector: string) => selector === '[data-profile-format="story"]' ? target : null,
  };
  const documentStub = {
    hidden: false,
    addEventListener: () => {},
    activeElement: { dataset: { profileFormat: "story" } },
    querySelector: (selector: string) =>
      selector === "#profile-content" ? host : selector === "#profile-status" ? status : null,
    querySelectorAll: () => [],
  };
  const box = sandbox({
    document: documentStub,
    $: (selector: string) => documentStub.querySelector(selector),
  });
  box.state.operator = {
    accounts: [],
    delivery: [entry(), entry({ draftId: "dr_story", format: "story", kind: "story" })],
  };
  box.state.profile.format = "story";
  box.renderProfile();
  assert.deepEqual(focused, [{ preventScroll: true }]);
  // The first data render only primes the live region: no announcement yet.
  assert.equal(status.textContent, "");
  // The live region is outside the replaced container: only its text changes.
  assert.doesNotMatch(host.innerHTML, /role="status"/u);
  assert.doesNotMatch(host.innerHTML, /profile-status/u);
  box.state.profile.format = "feed";
  box.renderProfile();
  assert.equal(status.textContent, "Format Feed: 1 Beitrag");
  box.state.profile.format = "story";
  box.renderProfile();
  assert.equal(status.textContent, "Format Story: 1 Beitrag");
  assert.equal(box.profileFocusSelector({ dataset: { profileGroup: "" } }), "[data-profile-group]");
  assert.equal(box.profileFocusSelector({ dataset: { profileFormat: 'sto"ry' } }), '[data-profile-format="sto\\"ry"]');
  assert.equal(box.profileFocusSelector({ dataset: { newPost: "" } }), "[data-new-post]");
  assert.equal(box.profileFocusSelector({ dataset: { slotManual: "" } }), "[data-slot-manual]");
  // The reschedule button is a mapped target; its index disambiguates repeats.
  assert.equal(box.profileFocusSelector({ dataset: { reschedule: "dr_1" } }), "[data-reschedule]");
  assert.equal(box.profileFocusSelector(null), "");
});

test("focus restore keeps the same control when a data attribute matches several elements", () => {
  const focused: string[] = [];
  const first = { dataset: { profileDraft: "dr_1" }, focus: () => { focused.push("first"); } };
  const second = { dataset: { profileDraft: "dr_1" }, focus: () => { focused.push("second"); } };
  const host = {
    innerHTML: "",
    contains: (node: unknown) => node === second,
    // The first match is the wrong element: only the remembered index is right.
    querySelector: () => first,
    querySelectorAll: () => [first, second],
  };
  const documentStub = {
    hidden: false, addEventListener: () => {}, activeElement: second,
    querySelector: (selector: string) => selector === "#profile-content" ? host : null,
    querySelectorAll: () => [],
  };
  const box = sandbox({
    document: documentStub,
    $: (selector: string) => documentStub.querySelector(selector),
  });
  box.state.operator = { accounts: [], delivery: [entry(), entry({ draftId: "dr_2" })] };
  box.renderProfile();
  assert.deepEqual(focused, ["second"]);
});

test("focus restore prefers the remembered control kind when the match list shifts", () => {
  const focused: string[] = [];
  const remembered = {
    dataset: { profileDraft: "dr_1" }, tagName: "BUTTON", className: "story-ring",
    focus: () => {},
  };
  const before = [{ tagName: "SPAN", className: "timeline-thumb" }, remembered];
  const wrongAtSameIndex = { tagName: "DIV", className: "grid-cell", focus: () => { focused.push("wrong"); } };
  const sameKind = { tagName: "BUTTON", className: "story-ring", focus: () => { focused.push("same-kind"); } };
  const after = [{ tagName: "A", className: "small" }, wrongAtSameIndex, sameKind];
  let calls = 0;
  const host = {
    innerHTML: "",
    contains: (node: unknown) => node === remembered,
    querySelector: () => after[0],
    querySelectorAll: () => (calls++ === 0 ? before : after),
  };
  const documentStub = {
    hidden: false, addEventListener: () => {}, activeElement: remembered,
    querySelector: (selector: string) => selector === "#profile-content" ? host : null,
    querySelectorAll: () => [],
  };
  const box = sandbox({
    document: documentStub,
    $: (selector: string) => documentStub.querySelector(selector),
  });
  box.state.operator = { accounts: [], delivery: [entry(), entry({ draftId: "dr_2" })] };
  box.renderProfile();
  // Index 1 now holds a different control; the remembered BUTTON.story-ring wins.
  assert.deepEqual(focused, ["same-kind"]);
});

test("focus restore regains an activated chip when its state class changes", () => {
  const focused: string[] = [];
  const remembered = {
    dataset: { profileFormat: "story" }, tagName: "BUTTON", className: "chip",
    focus: () => { focused.push("remembered"); },
  };
  // Before the render the chip is the second match; after activation it is
  // still there, but re-rendered as "chip active" while another chip is first.
  const before = [{ tagName: "BUTTON", className: "chip" }, remembered];
  const other = { tagName: "BUTTON", className: "chip", focus: () => { focused.push("other"); } };
  const activated = { tagName: "BUTTON", className: "chip active", focus: () => { focused.push("activated"); } };
  const after = [other, activated];
  let calls = 0;
  const host = {
    innerHTML: "",
    contains: (node: unknown) => node === remembered,
    querySelector: () => after[0],
    querySelectorAll: () => (calls++ === 0 ? before : after),
  };
  const documentStub = {
    hidden: false, addEventListener: () => {}, activeElement: remembered,
    querySelector: (selector: string) => selector === "#profile-content" ? host : null,
    querySelectorAll: () => [],
  };
  const box = sandbox({
    document: documentStub,
    $: (selector: string) => documentStub.querySelector(selector),
  });
  box.state.operator = { accounts: [], delivery: [entry({ format: "story", kind: "story" })] };
  box.state.profile.format = "story";
  box.renderProfile();
  // Identity is tag plus base class, not the changing state class.
  assert.deepEqual(focused, ["activated"]);
});

test("focus restore falls back to the heading when no same-kind control exists", () => {
  const focused: string[] = [];
  const remembered = {
    dataset: { profileDraft: "dr_1" }, tagName: "BUTTON", className: "story-ring",
    focus: () => {},
  };
  const before = [{ tagName: "SPAN", className: "timeline-thumb" }, remembered];
  // The remembered index is gone and the only remaining match is another kind.
  const unrelated = { tagName: "DIV", className: "grid-cell", focus: () => { focused.push("unrelated"); } };
  const after = [unrelated];
  let calls = 0;
  const heading = { focus: () => { focused.push("heading"); } };
  const host = {
    innerHTML: "",
    contains: (node: unknown) => node === remembered,
    querySelector: () => after[0],
    querySelectorAll: () => (calls++ === 0 ? before : after),
  };
  const documentStub = {
    hidden: false, addEventListener: () => {}, activeElement: remembered,
    querySelector: (selector: string) => selector === "#profile-content" ? host
      : selector === "#profile-heading" ? heading : null,
    querySelectorAll: () => [],
  };
  const box = sandbox({
    document: documentStub,
    $: (selector: string) => documentStub.querySelector(selector),
  });
  box.state.operator = { accounts: [], delivery: [entry(), entry({ draftId: "dr_2" })] };
  box.renderProfile();
  assert.deepEqual(focused, ["heading"]);
});

test("a focus target that refuses focus falls back to the profile heading", () => {
  const focused: string[] = [];
  const remembered = {
    dataset: { profileFormat: "story" }, tagName: "BUTTON", className: "chip",
    focus: () => {},
  };
  // The re-rendered control is disabled: focus() silently does nothing.
  const disabled = { tagName: "BUTTON", className: "chip", focus: () => {} };
  const heading = { focus: () => { focused.push("heading"); } };
  const host = {
    innerHTML: "",
    contains: (node: unknown) => node === remembered,
    querySelector: (selector: string) => selector.startsWith('[data-profile-format') ? disabled : null,
    querySelectorAll: (selector: string) => selector.startsWith('[data-profile-format') ? [disabled] : [],
  };
  const documentStub = {
    hidden: false, addEventListener: () => {}, activeElement: remembered,
    querySelector: (selector: string) => selector === "#profile-content" ? host
      : selector === "#profile-heading" ? heading : null,
    querySelectorAll: () => [],
  };
  const box = sandbox({
    document: documentStub,
    $: (selector: string) => documentStub.querySelector(selector),
  });
  box.state.operator = { accounts: [], delivery: [entry({ format: "story", kind: "story" })] };
  box.state.profile.format = "story";
  box.renderProfile();
  assert.deepEqual(focused, ["heading"]);
});

test("an invalid manual time keeps focus inside the open dialog", () => {
  const focused: string[] = [];
  const heading = { focus: () => { focused.push("dialog-heading"); } };
  const profileHeading = { focus: () => { focused.push("profile-heading"); } };
  const manual = { value: "keine Zeit" };
  const active = { dataset: {}, id: "" };
  const host = {
    innerHTML: "",
    contains: (node: unknown) => node === active,
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  const listeners = new Map<string, ((event: unknown) => void)[]>();
  const documentStub = {
    hidden: false, activeElement: active,
    addEventListener: (type: string, handler: (event: unknown) => void) => {
      const list = listeners.get(type) ?? [];
      list.push(handler);
      listeners.set(type, list);
    },
    querySelector: (selector: string) => selector === "#profile-content" ? host
      : selector === "#slot-manual-time" ? manual
        : selector === "#reschedule-heading" ? heading
          : selector === "#profile-heading" ? profileHeading
            : null,
    querySelectorAll: () => [],
  };
  const box = sandbox({
    document: documentStub,
    $: (selector: string) => documentStub.querySelector(selector),
  });
  box.state.operator = { accounts: [], delivery: [entry()] };
  box.state.profile.dialog = {
    order: ["dr_1"], anchorId: "dr_1", slots: [], preview: [], manualTime: "",
    error: null, saving: false,
  };
  const dispatch = (type: string, event: unknown) => {
    for (const handler of listeners.get(type) ?? []) handler(event);
  };
  dispatch("click", {
    target: { closest: (selector: string) => selector === "[data-slot-manual]" ? {} : null },
  });
  assert.deepEqual(focused, ["dialog-heading"]);
  // Without a dialog the profile heading is the stable fallback.
  box.state.profile.dialog = null;
  box.renderProfile();
  assert.deepEqual(focused, ["dialog-heading", "profile-heading"]);
});

test("an account filter that disappeared resets to all instead of hiding the grid", () => {
  const box = sandbox();
  box.state.operator = {
    accounts: [{ id: "acc", username: "eins" }, { id: "acc2", username: "zwei" }],
    delivery: [entry({ draftId: "a", accountId: "acc" }), entry({ draftId: "b", accountId: "acc2" })],
  };
  box.selectProfileAccount("acc2");
  assert.deepEqual(box.profilePosts().map((item) => item.draftId), ["b"]);
  // The selected account vanished: its chip is gone, so the filter must not stay.
  box.state.operator = {
    accounts: [{ id: "acc", username: "eins" }],
    delivery: [entry({ draftId: "a", accountId: "acc" }), entry({ draftId: "x", accountId: null })],
  };
  box.renderProfile();
  assert.equal(box.state.profile.account, "all");
  assert.deepEqual(box.profilePosts().map((item) => item.draftId), ["a", "x"]);
});

test("switching accounts resets a format the new account does not have", () => {
  const box = sandbox();
  box.state.operator = {
    accounts: [{ id: "acc", username: "eins" }, { id: "acc2", username: "zwei" }],
    delivery: [
      entry({ draftId: "a", accountId: "acc", format: "feed" }),
      entry({ draftId: "b", accountId: "acc2", format: "story", kind: "story" }),
    ],
  };
  box.state.profile.format = "feed";
  box.selectProfileAccount("acc2");
  // The active format has no entry on the new account: the grid would be empty.
  assert.equal(box.state.profile.format, "all");
  assert.deepEqual(box.profileStories().map((item) => item.draftId), ["b"]);
  // A format that does exist on the new account is kept.
  box.state.profile.format = "story";
  box.selectProfileAccount("all");
  assert.equal(box.state.profile.format, "story");
});

test("the draft stepper derives images, people, text and approval from loaded detail", () => {
  const box = sandbox();
  const draft = {
    revision: 3, approvedRevision: null as number | null, status: "draft", caption: "",
    images: [] as { role: string }[], people: [] as { confirmed: boolean }[],
  };
  let stages = box.profileStepperStages(draft);
  assert.deepEqual(stages.map((stage) => [stage.key, stage.state]), [
    ["bilder", "warn"], ["personen", "done"], ["text", "warn"], ["freigabe", "open"],
  ]);
  draft.approvedRevision = 2;
  stages = box.profileStepperStages(draft);
  assert.equal(stages[3]!.state, "warn");
  assert.match(stages[3]!.detail, /Freigabe veraltet/u);
  draft.approvedRevision = 3;
  assert.equal(box.profileStepperStages(draft)[3]!.state, "done");

  // A running publish is bound in the terminal even while the revision moved on.
  const publishing = box.profileStepperStages({
    revision: 4, approvedRevision: 3, status: "publishing", caption: "x",
    images: [{ role: "main" }], people: [],
  });
  assert.equal(publishing[3]!.state, "done");
  assert.match(publishing[3]!.detail, /im Terminal gebunden/u);

  const html = box.profileStepper({
    ...draft, caption: "Text", images: [{ role: "main" }, { role: "alternative" }],
    people: [{ confirmed: false }, { confirmed: true }],
  });
  // A progress display is a labelled section, not a navigation landmark.
  assert.doesNotMatch(html, /<nav/u);
  assert.match(html, /<section class="profile-stepper" aria-label="Fortschritt des Entwurfs">/u);
  assert.match(html, /<ol role="list">/u);
  assert.match(html, /1 Bild/u);
  assert.match(html, /1 unbestätigt/u);
  assert.match(html, /Caption gesetzt/u);
  assert.match(html, /freigegeben/u);
});
