/**
 * Profile stage 2 (issue #110): upcoming 7-day timeline, format filter,
 * progress stepper, "Zuletzt veröffentlicht" strip, mini contact sheet and
 * account grouping.
 *
 * Everything here is read-only: it renders delivery data that already exists
 * and never approves, schedules, publishes or stops anything. A separate
 * fragment keeps ui-script-profile.ts under the 600-line gate; all fragments
 * share one scope when the client script is concatenated.
 *
 * Open-question defaults (recorded here and in issue #110):
 * - "Veröffentlicht" is its own strip in the profile view; the archive keeps
 *   the full history.
 * - Agent suggestions stay in their existing panel.
 * - Target errors never reach this view as raw codes: DeliveryEntry carries no
 *   error text, only a German state badge.
 * - Refresh stays the "Neu laden" button plus the existing refresh on
 *   visibilitychange and pageshow; there is no polling.
 */
export const PROFILE_STAGE2 = `
  const PROFILE_TIMELINE_DAYS = 7;
  const PROFILE_PUBLISHED_LIMIT = 8;
  const PROFILE_STEPPER_SYMBOLS = { done: "✓", warn: "!", open: "○" };

  function profileInitials(name) {
    const text = String(name || "").replace(/^@/, "").trim();
    return (text.slice(0, 2) || "?").toUpperCase();
  }

  /**
   * Account chips. Avatars come only from the existing avatarUrl()/ensureAvatar()
   * path (http(s) validated, cached by the server); initials stay the fallback.
   */
  function profileAccountChips(accounts) {
    if (accounts.length <= 1) return "";
    const chip = (id, text, leading) => {
      const active = state.profile.account === id;
      return '<button class="chip profile-account-chip' + (active ? " active" : "") +
        '" data-profile-account="' + esc(id) + '" aria-pressed="' + (active ? "true" : "false") + '">' +
        (leading || "") + esc(text) + '</button>';
    };
    return '<div class="profile-chips" role="group" aria-label="Konto-Filter">' +
      chip("all", "Alle Konten", "") +
      accounts.map((account) => {
        ensureAvatar(account);
        const avatar = avatarUrl(account);
        return chip(account.id, "@" + account.username, avatar
          ? '<img class="profile-chip-avatar" src="' + esc(avatar) + '" alt="">'
          : '<span class="chip-initials" aria-hidden="true">' + esc(profileInitials(account.username)) + '</span>');
      }).join("") +
      '</div>';
  }

  /**
   * Formats that have an entry, plus the active filter even when its format
   * disappeared from the data - otherwise the active chip would vanish and
   * the filter could never be reset.
   */
  function profileFormats() {
    // Scope to the selected account (never to the active format filter, or the
    // chips would hide each other): formats of other accounts only lead to an
    // empty grid.
    const account = state.profile.account || "all";
    const entries = profileEntries().filter((entry) => account === "all" || entry.accountId === account);
    const present = new Set(entries.map((entry) => entry.format).filter(Boolean));
    const known = Object.keys(LABELS.format).filter((format) => present.has(format));
    const formats = known.concat([...present].filter((format) => !LABELS.format[format]));
    const current = state.profile.format;
    if (current && current !== "all" && !formats.includes(current)) formats.push(current);
    return formats;
  }

  /** Format chips only when more than one format exists or a filter is active. */
  function profileFormatChips() {
    const formats = profileFormats();
    const current = state.profile.format || "all";
    if (formats.length <= 1 && current === "all") return "";
    const options = [{ id: "all", text: "Alle Formate" }]
      .concat(formats.map((format) => ({ id: format, text: label(LABELS.format, format) })));
    return '<div class="profile-chips" role="group" aria-label="Format-Filter">' +
      options.map((option) => '<button class="chip' + (current === option.id ? " active" : "") +
        '" data-profile-format="' + esc(option.id) + '" aria-pressed="' +
        (current === option.id ? "true" : "false") + '">' + esc(option.text) + '</button>').join("") +
      '</div>';
  }

  /** Client-side grouping toggle; only meaningful with several accounts. */
  function profileGroupChip(accounts) {
    if (accounts.length <= 1) return "";
    // A selected account already is a group: the chip must not claim grouping
    // while profileGridBody renders without group headings.
    const active = state.profile.group === true && state.profile.account === "all";
    return '<button class="chip' + (active ? " active" : "") + '" data-profile-group aria-pressed="' +
      (active ? "true" : "false") + '">Nach Konto gruppieren</button>';
  }

  /** Formats that actually exist on an account; the filter must stay reachable. */
  function profileAccountFormats(account) {
    return new Set(profileEntries()
      .filter((entry) => account === "all" || entry.accountId === account)
      .map((entry) => entry.format).filter(Boolean));
  }

  function selectProfileAccount(id) {
    state.profile.account = id;
    // Grouping spans all accounts; selecting one narrows the grid instead.
    if (id !== "all") state.profile.group = false;
    // A format that the new account does not have would only leave an empty
    // grid: reset it to all (the chip stays resettable either way).
    const format = state.profile.format;
    if (format && format !== "all" && !profileAccountFormats(id).has(format)) state.profile.format = "all";
    renderProfile();
  }

  /** A filter whose subject disappeared must not keep hiding the grid. */
  function profileSyncFilters(accounts) {
    const account = state.profile.account;
    if (account && account !== "all" &&
      (accounts.length <= 1 || !accounts.some((item) => item.id === account))) {
      state.profile.account = "all";
    }
    // Grouping needs several accounts; after a shrink the chip is gone and the
    // live region must not announce "Nach Konto gruppiert" over a flat grid.
    if (accounts.length <= 1) state.profile.group = false;
  }

  function profileGridBody(posts) {
    const group = state.profile.group === true && state.profile.account === "all" && profileAccounts().length > 1;
    if (!group) return posts.map(profileCell).join("");
    const groups = new Map();
    for (const entry of posts) {
      const key = entry.accountId || "";
      const list = groups.get(key) || [];
      list.push(entry);
      groups.set(key, list);
    }
    return [...groups.entries()].map(([accountId, list]) => {
      const account = accountById(accountId);
      return '<h3 class="profile-group-head">' + (account ? "@" + esc(account.username) : "Ohne Konto") +
        ' <span class="muted small">' + list.length + '</span></h3>' + list.map(profileCell).join("");
    }).join("");
  }

  // Only states that can still act in the future belong in "Demnächst": a
  // failed or stopped entry with a future time is terminal, not upcoming.
  const PROFILE_UPCOMING_STATES = ["planned", "scheduled", "publishing"];

  /** Upcoming entries in the next seven days, soonest first. */
  function profileUpcoming() {
    const now = Date.now();
    // End of the seventh local day, so every entry inside the window has a
    // column in the strip (a rolling 7*24h could fall into an eighth day).
    const today = new Date();
    const end = new Date(today.getFullYear(), today.getMonth(), today.getDate() + PROFILE_TIMELINE_DAYS).getTime();
    return profileVisible().filter((entry) => {
      if (!PROFILE_UPCOMING_STATES.includes(entry.state)) return false;
      const at = profileAt(entry);
      const time = at ? new Date(at).getTime() : NaN;
      return Number.isFinite(time) && time >= now && time < end;
    }).sort((a, b) => String(profileAt(a)).localeCompare(String(profileAt(b))));
  }

  function profileTimelineItem(entry, dayLabel) {
    const account = accountById(entry.accountId);
    const at = profileAt(entry);
    const time = at ? new Date(at).toLocaleTimeString("de-AT", { hour: "2-digit", minute: "2-digit" }) : "–";
    const who = account ? "@" + account.username : entry.title || "Beitrag";
    const key = entry.draftId ? ' data-profile-draft="' + esc(entry.draftId) + '"'
      : entry.mediaId ? ' data-profile-media="' + esc(entry.mediaId) + '"' : "";
    return '<button type="button" class="timeline-item"' + key +
      ' aria-label="' + esc((entry.title || "Beitrag") + " " + dayLabel + " um " + time + " · " + who + " öffnen") + '">' +
      '<span class="timeline-thumb">' + profileThumb(entry) + '</span>' +
      '<span class="timeline-meta"><strong>' + esc(time) + '</strong><span>' + esc(who) + '</span></span></button>';
  }

  /** Horizontal seven-day strip; deliberately not a month calendar. */
  function profileTimeline() {
    const upcoming = profileUpcoming();
    if (!upcoming.length) return "";
    const start = new Date();
    const days = [];
    for (let offset = 0; offset < PROFILE_TIMELINE_DAYS; offset++) {
      const day = new Date(start.getFullYear(), start.getMonth(), start.getDate() + offset);
      const date = day.getDate() + "." + (day.getMonth() + 1) + ".";
      days.push({
        key: localStamp(day).slice(0, 10),
        label: (offset === 0 ? "Heute, " : offset === 1 ? "Morgen, " : WEEKDAYS[day.getDay()] + ", ") + date,
        spoken: offset === 0 ? "heute, " + date : offset === 1 ? "morgen, " + date
          : "am " + WEEKDAYS[day.getDay()] + ", " + date,
        items: [],
      });
    }
    const byKey = new Map(days.map((day) => [day.key, day]));
    for (const entry of upcoming) {
      const day = byKey.get(localStamp(new Date(profileAt(entry))).slice(0, 10));
      if (day) day.items.push(entry);
    }
    return '<section class="profile-strip" aria-labelledby="profile-timeline-heading">' +
      '<h3 id="profile-timeline-heading" class="profile-subhead">Demnächst · nächste 7 Tage</h3>' +
      '<ol class="profile-timeline" role="list">' + days.map((day) => '<li class="timeline-day">' +
        '<span class="timeline-day-head">' + esc(day.label) + '</span>' +
        (day.items.length ? day.items.map((entry) => profileTimelineItem(entry, day.spoken)).join("")
          : '<span class="muted small" aria-hidden="true">–</span>') +
        '</li>').join("") + '</ol></section>';
  }

  function profilePublished() {
    return profileVisible()
      .filter((entry) => entry.state === "published" || entry.state === "published_with_warnings")
      .sort((a, b) => String(profileAt(b)).localeCompare(String(profileAt(a))))
      .slice(0, PROFILE_PUBLISHED_LIMIT);
  }

  /**
   * Permalink first, then the draft's series reference, then the archive media
   * id - the best reference that already exists in the projection. Nothing is
   * fetched or resolved here. The label is deliberately neutral ("Beitrag
   * ansehen"): a stored permalink can be an Instagram or a Facebook Page URL.
   * The accessible name starts with that visible phrase and adds account and
   * date plus the new-tab hint, so it stays distinguishable per entry.
   */
  function profilePublishedRef(entry, account) {
    if (entry.permalink) {
      const name = "Beitrag ansehen: " + (account ? "@" + account.username + ", " : "") +
        profileTime(entry) + " (öffnet in neuem Tab)";
      return '<a class="small" href="' + esc(entry.permalink) +
        '" target="_blank" rel="noopener noreferrer" aria-label="' + esc(name) +
        '">Beitrag ansehen <span aria-hidden="true">↗</span></a>';
    }
    if (entry.seriesRef) return '<span class="muted small">Serie: ' + esc(entry.seriesRef) + '</span>';
    if (entry.mediaId) {
      return '<span class="muted small">Archiv-Medium <span class="tech">#' +
        esc(entry.mediaId.slice(-6)) + '</span> · kein Permalink gespeichert</span>';
    }
    return '<span class="muted small">kein Permalink gespeichert</span>';
  }

  function profileLastPublished() {
    const published = profilePublished();
    if (!published.length) return "";
    return '<section class="profile-strip" aria-labelledby="profile-published-heading">' +
      '<h3 id="profile-published-heading" class="profile-subhead">Zuletzt veröffentlicht</h3>' +
      '<p class="muted small">Nur lesend: veröffentlichte Entwürfe und Archiv-Medien. Die vollständige Historie liegt im Archiv.</p>' +
      '<ol class="profile-published" role="list">' + published.map((entry) => {
        const account = accountById(entry.accountId);
        return '<li class="published-item"><span class="timeline-thumb">' + profileThumb(entry) + '</span>' +
          '<span class="published-meta"><strong>' + esc(entry.title || "Beitrag") + '</strong>' +
          '<span class="muted small">' + esc(profileTime(entry)) +
          (account ? " · @" + esc(account.username) : "") + '</span>' +
          profilePublishedRef(entry, account) + '</span></li>';
      }).join("") + '</ol></section>';
  }

  /**
   * Up to four miniatures plus "+n" - only for entries backed by local draft
   * images. Archive carousels keep their single cover: every extra child would
   * hit the on-demand thumbnail route (and possibly a Graph call) for up to
   * four ids per entry, while the cover is the one already shown and cached.
   */
  function profileContactSheet(entry) {
    const assets = entry.contactAssetIds || [];
    const total = entry.imageCount || 0;
    if (total <= 1 || !assets.length) return "";
    const thumbs = assets.slice(0, 4).map((id) => '<img src="' + esc(previewUrl(id)) +
      '" alt="" loading="lazy" onerror="this.remove()">');
    const more = Math.max(0, total - thumbs.length);
    return '<span class="profile-sheet" aria-hidden="true">' + thumbs.join("") +
      (more > 0 ? '<span class="profile-sheet-more">+' + more + '</span>' : "") + '</span>';
  }

  /**
   * Read-only progress derived from the already loaded draft detail:
   * Bilder · Personen · Text · Freigabe-Terminal. No extra request per tile.
   */
  function profileStepperStages(draft) {
    const images = (draft && draft.images) || [];
    const main = images.filter((image) => image.role === "main");
    const people = (draft && draft.people) || [];
    const unconfirmed = people.filter((person) => !person.confirmed).length;
    const caption = String((draft && draft.caption) || "").trim();
    const approvedRevision = draft ? draft.approvedRevision : null;
    const hasApproval = approvedRevision !== null && approvedRevision !== undefined;
    const approved = hasApproval && Number(approvedRevision) === Number(draft.revision);
    const stale = hasApproval && !approved;
    const bound = !!(draft && ["scheduled", "publishing", "published", "published_with_warning"].includes(draft.status));
    return [
      { key: "bilder", text: "Bilder", state: main.length ? "done" : "warn",
        detail: main.length ? main.length + (main.length === 1 ? " Bild" : " Bilder") : "kein Bild" },
      { key: "personen", text: "Personen", state: unconfirmed ? "warn" : "done",
        detail: !people.length ? "keine" : unconfirmed ? unconfirmed + " unbestätigt" : people.length + " bestätigt" },
      { key: "text", text: "Text", state: caption ? "done" : "warn",
        detail: caption ? "Caption gesetzt" : "Caption fehlt" },
      { key: "freigabe", text: "Freigabe-Terminal", state: approved || bound ? "done" : stale ? "warn" : "open",
        detail: approved ? "freigegeben" : bound ? "im Terminal gebunden" : stale ? "Freigabe veraltet" : "offen – nur im Terminal" },
    ];
  }

  function profileStepper(draft) {
    if (!draft) return "";
    return '<section class="profile-stepper" aria-label="Fortschritt des Entwurfs"><ol role="list">' +
      profileStepperStages(draft).map((stage) => '<li class="stepper-step ' + stage.state + '">' +
        '<span class="stepper-symbol" aria-hidden="true">' + PROFILE_STEPPER_SYMBOLS[stage.state] + '</span>' +
        '<span class="stepper-text"><strong>' + esc(stage.text) + '</strong>' +
        '<span class="muted small">' + esc(stage.detail) + '</span></span></li>').join("") +
      '</ol></section>';
  }

  /**
   * A re-render replaces #profile-content via innerHTML and drops keyboard
   * focus. The focused control is remembered by its data attribute (or id) and
   * the same match is focused again after the render; the persistent live
   * region outside #profile-content announces the new filter result.
   */
  function profileFocusSelector(node) {
    if (!node || !node.dataset) return "";
    const data = node.dataset;
    const attr = (name, value) =>
      '[data-' + name + '="' + String(value).replace(/["\\\\]/g, "\\\\$&") + '"]';
    if (data.profileFormat) return attr("profile-format", data.profileFormat);
    if (data.profileAccount) return attr("profile-account", data.profileAccount);
    if (data.profileDraft) return attr("profile-draft", data.profileDraft);
    if (data.profileMedia) return attr("profile-media", data.profileMedia);
    if (data.profileGroup !== undefined) return "[data-profile-group]";
    if (data.profileRefresh !== undefined) return "[data-profile-refresh]";
    if (data.newPost !== undefined) return "[data-new-post]";
    if (data.composeClose !== undefined) return "[data-compose-close]";
    if (data.composeCreate !== undefined) return "[data-compose-create]";
    if (data.reschedule !== undefined) return "[data-reschedule]";
    const slot = { slotAuto: "auto", slotManual: "manual", slotInsights: "insights", slotMove: "move", slotCancel: "cancel" };
    for (const key of Object.keys(slot)) if (data[key] !== undefined) return "[data-slot-" + slot[key] + "]";
    return node.id ? "#" + node.id : "";
  }

  /**
   * State classes ("active") change between renders; only the base class is
   * part of a control's identity.
   */
  function profileFocusClass(node) {
    return String((node && node.className) || "").trim().split(/\\s+/)[0] || "";
  }

  /**
   * Remember more than a selector: grid cell, story ring, story copy and
   * timeline item share data-profile-draft, so the index among all matches is
   * part of the identity. Controls inside the replaced container also get a
   * fallback when no equivalent exists after the render.
   */
  function profileFocusKey(node, host) {
    if (!node || !node.dataset) return null;
    const selector = profileFocusSelector(node);
    const inside = !!(host && typeof host.contains === "function" && host.contains(node));
    if (!selector && !inside) return null;
    let index = 0;
    if (selector && host && typeof host.querySelectorAll === "function") {
      const matches = Array.from(host.querySelectorAll(selector));
      const at = matches.indexOf(node);
      if (at >= 0) index = at;
    }
    // The match count can change between renders; tag and base class identify
    // the remembered kind of control even when its index now points elsewhere.
    return {
      selector, index, fallback: inside,
      tag: node.tagName || "", className: profileFocusClass(node),
    };
  }

  function profileRestoreFocus(host, key) {
    if (!key || !host) return;
    let next = null;
    if (key.selector) {
      const matches = typeof host.querySelectorAll === "function"
        ? Array.from(host.querySelectorAll(key.selector)) : [];
      next = matches[key.index] || null;
      if (key.tag && (!next || next.tagName !== key.tag || profileFocusClass(next) !== key.className)) {
        // No same-kind control: rather than focusing an unrelated match, fall
        // through to the dialog/heading fallback below.
        next = matches.find((item) => item.tagName === key.tag && profileFocusClass(item) === key.className) || null;
      }
      if (!next && !matches.length && typeof host.querySelector === "function") next = host.querySelector(key.selector);
    }
    if (next && typeof next.focus === "function") {
      next.focus({ preventScroll: true });
      // A disabled control silently swallows focus; only then try the fallback.
      if (document.activeElement === next) return;
    }
    if (!key.fallback) return;
    // A dialog keeps focus inside itself; otherwise the profile heading is the
    // stable anchor instead of dropping focus to body.
    const dialogHeading = state.profile.dialog ? $("#reschedule-heading") : null;
    if (dialogHeading && typeof dialogHeading.focus === "function") { dialogHeading.focus({ preventScroll: true }); return; }
    if (state.profile.dialog) {
      const first = dialogFocusables()[0];
      if (first && typeof first.focus === "function") { first.focus({ preventScroll: true }); return; }
    }
    const heading = $("#profile-heading");
    if (heading && typeof heading.focus === "function") heading.focus({ preventScroll: true });
  }

  /** Polite summary of the current filter result, updated in the persistent live region. */
  function profileAnnouncement() {
    const count = profileVisible().length;
    const format = state.profile.format && state.profile.format !== "all" ? label(LABELS.format, state.profile.format) : "";
    const account = state.profile.account && state.profile.account !== "all" ? accountById(state.profile.account) : null;
    const scope = format ? "Format " + format
      : account ? "Konto @" + account.username
      : state.profile.group === true ? "Nach Konto gruppiert" : "Alle Beiträge";
    return scope + ": " + count + (count === 1 ? " Beitrag" : " Beiträge");
  }

  // The first data render only primes the text: the persistent live region
  // must not announce "Alle Beiträge: N Beiträge" before any user action.
  let profileStatusText = null;

  /** The live region lives outside #profile-content, so only its text changes. */
  function profileStatusUpdate() {
    const node = $("#profile-status");
    if (!node) return;
    const text = profileAnnouncement();
    const previous = profileStatusText;
    profileStatusText = text;
    // Only a change against the primed value is announced; unchanged text must
    // not re-announce on unrelated renders.
    if (previous === null || previous === text) return;
    if (node.textContent !== text) node.textContent = text;
  }

  document.addEventListener("click", (event) => {
    const el = event.target;
    if (!el || typeof el.closest !== "function") return;
    const formatChip = el.closest("[data-profile-format]");
    if (formatChip) { state.profile.format = formatChip.dataset.profileFormat; renderProfile(); return; }
    if (el.closest("[data-profile-group]")) {
      state.profile.group = !state.profile.group;
      // Grouping only makes sense across all accounts; a selected account
      // already is a group.
      if (state.profile.group) state.profile.account = "all";
      renderProfile();
    }
  });
`;
