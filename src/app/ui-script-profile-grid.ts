/**
 * Grid and story rendering for the profile preview (#102). A separate fragment
 * keeps ui-script-profile.ts under the 600-line gate; all fragments share one
 * scope when the client script is concatenated.
 */
export const PROFILE_GRID = `
  function profileStateMeta(entry) {
    // "terminiert" only with a real time; approved/planned without one is "geplant".
    if (entry.state === "scheduled" && !entry.scheduledUtc && !entry.dueAt) return PROFILE_STATES.planned;
    return PROFILE_STATES[entry.state] || PROFILE_STATES.planned;
  }
  function profileThumb(entry) {
    const src = entry.mediaId
      ? archiveThumbUrl(entry.mediaId)
      : entry.thumbnailAssetId ? previewUrl(entry.thumbnailAssetId) : "";
    return '<span class="profile-thumb"><span class="profile-placeholder" aria-hidden="true">Kein Bild</span>' +
      (src ? '<img src="' + esc(src) + '" alt="" loading="lazy" onerror="this.remove()">' : "") + '</span>';
  }
  function profileBadge(entry) {
    const meta = profileStateMeta(entry);
    return '<span class="badge profile-badge ' + meta.tone + '"><span aria-hidden="true">' + meta.symbol +
      '</span> ' + esc(meta.text) + '</span>';
  }
  function profileIdentity(entry) {
    const account = accountById(entry.accountId);
    const parts = [entry.title || "Beitrag", profileStateMeta(entry).text, profileTime(entry)];
    if (entry.imageCount > 1) parts.push(entry.imageCount + " Bilder");
    if (account) parts.push("@" + account.username);
    return parts.join(" · ");
  }
  function profileCell(entry) {
    const format = label(LABELS.format, entry.format);
    const future = reschedulable(entry);
    const draggable = canEdit && future;
    const key = entry.draftId
      ? ' data-profile-draft="' + esc(entry.draftId) + '"'
      : entry.mediaId ? ' data-profile-media="' + esc(entry.mediaId) + '"' : "";
    return '<div class="profile-tile"><div class="grid-cell profile-cell' + (entry.draftId ? " clickable" : "") + '"' + key +
      ' role="button" tabindex="0" aria-label="' + esc(profileIdentity(entry)) + '"' +
      (draggable ? ' draggable="true"' : "") + ' title="' + esc(profileIdentity(entry)) + '">' +
      profileThumb(entry) + profileContactSheet(entry) +
      '<span class="profile-badges">' + profileBadge(entry) + '</span>' +
      '<span class="profile-meta"><strong>' + esc(format) + '</strong><span>' + esc(profileTime(entry)) + '</span></span>' +
      '</div>' +
      // The reschedule button is a sibling, never a button inside role="button".
      (future && canEdit ? '<button class="cell-op" data-reschedule="' + esc(entry.draftId) +
        '" aria-label="Termin ändern: ' + esc(entry.title || format) + '">◷</button>' : "") +
      '</div>';
  }
  function storyRow(entry) {
    const format = label(LABELS.format, entry.format);
    const meta = profileStateMeta(entry);
    return '<li class="story-item"><button class="story-ring story-ring-9x16" data-profile-draft="' + esc(entry.draftId) +
      '" aria-label="Story öffnen: ' + esc(entry.title || format) + '"><span class="story-ring-inner">' +
      profileThumb(entry) + '</span></button>' +
      '<button class="story-copy" data-profile-draft="' + esc(entry.draftId) + '"><strong>' +
      esc(entry.title || format) + '</strong><span class="muted small"><span aria-hidden="true">' + meta.symbol +
      '</span> ' + esc(meta.text) + ' · ' + esc(profileTime(entry)) + '</span></button></li>';
  }

  function dialogNode() { return document.querySelector ? document.querySelector(".profile-dialog") : null; }
  function dialogFocusables() {
    const node = dialogNode();
    if (!node || !node.querySelectorAll) return [];
    return Array.from(node.querySelectorAll(
      'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])'));
  }
  /** Keep Tab inside the modal dialog; returns true when it handled the key. */
  function trapDialogFocus(event) {
    // While another form is open the dialog is no longer the topmost element.
    if (!state.profile.dialog || state.profile.compose || state.sheetOpen || event.key !== "Tab") return false;
    const items = dialogFocusables();
    if (!items.length) return false;
    const first = items[0];
    const last = items[items.length - 1];
    if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); return true; }
    if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); return true; }
    return false;
  }
  /** A focus that escapes the modal is pulled back to its heading. */
  function keepDialogFocus(event) {
    const node = dialogNode();
    if (!state.profile.dialog || !node || !event.target) return;
    if (node.contains(event.target)) return;
    // Focus in a parallel overlay - the compose form or the approval sheet -
    // is legitimate; the dialog is not topmost while one of them is open.
    if (state.profile.compose || state.sheetOpen) return;
    if (event.target.closest && event.target.closest(".profile-compose")) return;
    const heading = $("#reschedule-heading");
    if (heading) heading.focus();
  }
  document.addEventListener("focusin", keepDialogFocus);

  /** The profile section can be hidden while its dialog state is still open. */
  function profileSectionVisible() {
    const node = $("#profile-section");
    return !node || !node.classList.contains("hidden");
  }
  /** Escape closes the dialog only while the section is actually visible. */
  function escapeDialog(event) {
    if (event.key !== "Escape" || !state.profile.dialog || !profileSectionVisible()) return false;
    event.preventDefault();
    closeProfileDialog();
    return true;
  }
`;
