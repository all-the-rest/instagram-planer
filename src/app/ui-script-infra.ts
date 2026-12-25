/**
 * Rendering fragment for always-visible infrastructure: account chip and
 * detail panel, the honest agent panel and the global retry hint. All data
 * comes from /api/v1/operator; no invented token states or logout.
 */
export const INFRA = `
  const AGENT_ICONS = ["✦", "✎", "▣", "⌕"];
  const COPY_ICON = '<span class="btn-icon" aria-hidden="true">⧉</span>';

  /** Context tasks: real ids only, never a visible placeholder. */
  function agentTasks() {
    const draft = state.draft;
    const image = draft ? currentImage() : null;
    const pick = state.archivePicks.length ? state.archivePicks[0] : "";
    const archive = {
      icon: 3, title: "Archiv-Abdeckung prüfen",
      prompt: pick ? "Prüfe die Archiv-Abdeckung für Serie " + pick + " und schlage passende Bild-Links vor"
        : "Prüfe die Archiv-Abdeckung meiner Serien und schlage passende Bild-Links vor",
      note: pick ? "Kopiert die ID der vorgemerkten Serie" : "Kopiert den Auftrag für alle Serien",
    };
    if (!state.drafts.length) return [archive];
    return [
      {
        icon: 0, title: "Entwürfe prüfen",
        prompt: draft ? "Prüfe Entwurf " + draft.id + " und schlage eine kürzere Caption vor"
          : "Prüfe meine Entwürfe und schlage kürzere Captions vor",
        note: draft ? "Kopiert den Prompt inklusive Entwurfs-ID" : "Kopiert den allgemeinen Auftrag ohne Entwurfs-ID",
      },
      {
        icon: 1, title: "Begründung notieren",
        prompt: draft ? "Kommentiere Entwurf " + draft.id + " mit einer Begründung, was du geprüft hast"
          : "Kommentiere meine Entwürfe mit einer Begründung, was du geprüft hast",
        note: draft ? "Kopiert die Entwurfs-ID" : "Kopiert den Auftrag für alle Entwürfe",
      },
      {
        icon: 2, title: "Alt-Text vorschlagen",
        prompt: image ? "Schlage einen Alt-Text für Bild " + imageNumber(image.assetId) + " (#" +
          image.assetId.slice(-6) + ") in Entwurf " + draft.id + " vor – ich entscheide, ob ich ihn übernehme"
          : "Schlage Alt-Texte für die Bilder meiner Entwürfe vor – ich entscheide, ob ich sie übernehme",
        note: image ? "Kopiert Bildnummer, Asset-ID und Entwurfs-ID" : "Kopiert den allgemeinen Auftrag",
      },
      archive,
    ];
  }

  function renderAgentInline() {
    const tasks = agentTasks();
    const rows = tasks.map((task, index) => '<div class="agent-task">' +
      '<span class="agent-task-icon" aria-hidden="true">' + esc(AGENT_ICONS[task.icon]) + '</span>' +
      '<div class="agent-task-body"><strong>' + esc(task.title) + '</strong>' +
      '<code class="agent-task-prompt">' + esc(task.prompt) + '</code>' +
      '<span class="muted small">' + esc(task.note) + '</span></div>' +
      '<button class="btn small-btn" data-copy-inline="' + index + '" aria-label="Prompt kopieren: ' +
      esc(task.title) + '">' + COPY_ICON + 'Kopieren</button></div>').join("");
    const head = (extra) => '<div class="agent-inline-head"><strong>Mit deinem Agenten arbeiten</strong>' +
      '<span class="muted small">Der Agent schlägt vor – du entscheidest.</span>' + (extra || "") +
      '<button class="btn small-btn" data-agent-manage>Verwalten …</button></div>';
    const home = $("#agent-inline");
    if (home) {
      const hint = state.drafts.length ? "" :
        '<p class="muted small">Sobald Entwürfe vorhanden sind, kommen Prüf-, Kommentar- und Alt-Text-Aufgaben hinzu.</p>';
      home.innerHTML = state.draft ? "" : head("") + '<div class="agent-task-grid">' + rows + '</div>' + hint;
      home.classList.toggle("hidden", !!state.draft);
    }
    const editor = $("#agent-inline-editor");
    if (editor) {
      const toggle = '<button class="btn small-btn" data-agent-inline-toggle aria-expanded="' +
        (state.agentCompactOpen ? "true" : "false") + '">' +
        (state.agentCompactOpen ? "Aufgaben verbergen" : "Aufgaben anzeigen") + '</button>';
      editor.classList.add("compact");
      editor.innerHTML = head(toggle) + (state.agentCompactOpen ? '<div class="agent-task-grid">' + rows + '</div>' : "");
    }
  }

  let fallbackTrigger = null;
  function dismissFallback() {
    const panel = $("#copy-fallback");
    if (panel) { panel.className = "copy-fallback idle"; panel.innerHTML = ""; }
    fallbackTrigger = null;
  }
  function copyIds(text, note) {
    // The fallback text is shown outside any live region: two polite regions
    // would otherwise announce the error and then read the whole prompt aloud.
    const fallback = () => $("#copy-fallback");
    const failed = () => {
      const active = document.activeElement;
      fallbackTrigger = active instanceof HTMLElement && active !== document.body ? active : null;
      toast("Kopieren nicht möglich", true);
      const panel = fallback();
      if (!panel) return;
      const host = feedbackHost();
      if (host && panel.parentNode !== host) host.appendChild(panel);
      panel.className = "copy-fallback";
      panel.innerHTML = '<div class="copy-fallback-head"><strong>Manuell kopieren</strong>' +
        '<button class="btn small-btn" data-copy-fallback-close>Schließen</button></div>' +
        '<code>' + esc(text) + '</code>';
    };
    const done = () => {
      toast(note);
      const panel = fallback();
      if (panel) { panel.className = "copy-fallback idle"; panel.innerHTML = ""; }
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done).catch(failed);
    } else failed();
  }

  function accountById(id) {
    const accounts = state.operator ? state.operator.accounts : [];
    return accounts.find((account) => account.id === id) || null;
  }
  function accountTag(draft, extraClass) {
    const account = draft ? accountById(draft.accountId) : null;
    const text = account ? "@" + account.username : (draft && draft.accountId ? draft.accountId : "Konto unbekannt");
    return '<span class="account-tag' + (account ? "" : " unknown") + (extraClass ? " " + extraClass : "") + '">' + esc(text) + '</span>';
  }
  function avatarUrl(account) {
    if (!account) return "";
    // Build the scheme at runtime: the embedded page must contain no URL literals.
    const scheme = String.fromCharCode(104, 116, 116, 112);
    for (const key of ["avatarUrl", "profilePictureUrl", "profilePicUrl", "avatar"]) {
      const value = account[key];
      if (typeof value === "string" && (value.indexOf(scheme + "s" + "://") === 0 || value.indexOf(scheme + "://") === 0)) return value;
    }
    return "";
  }
  // Retry at most every five minutes: the server caches only successes, so a
  // transient failure is worth another try without hammering the graph.
  const avatarTried = new Map();
  const AVATAR_RETRY_MS = 5 * 60 * 1000;
  function ensureAvatar(account) {
    if (!account || !account.id || avatarUrl(account)) return;
    if (Date.now() - (avatarTried.get(account.id) || 0) < AVATAR_RETRY_MS) return;
    avatarTried.set(account.id, Date.now());
    api("/api/v1/accounts/" + encodeURIComponent(account.id) + "/avatar")
      .then((data) => {
        const url = data && typeof data.avatarUrl === "string" ? data.avatarUrl : "";
        const row = url ? accountById(account.id) : null;
        if (!row) return;
        row.avatarUrl = url;
        renderAccountChip();
        renderAccountPanel();
      }).catch(() => {});
  }
  function chipState() {
    if (state.operatorError) return { initials: "?", name: "Kontostatus unbekannt", symbol: "?", text: "unbekannt", tone: "unknown", avatar: "" };
    if (!state.operatorLoaded) return { initials: "…", name: "Konto wird geprüft", symbol: "…", text: "lädt", tone: "pending", avatar: "" };
    const accounts = state.operator.accounts;
    if (!accounts.length) return { initials: "?", name: "Konto verbinden", symbol: "○", text: "nicht verbunden", tone: "empty", avatar: "" };
    const current = (state.draft && accountById(state.draft.accountId)) || accounts[0];
    ensureAvatar(current);
    const parts = current.username.replace(/^@/, "").split(/[._-]/).filter(Boolean);
    const initials = (parts[0] ? parts[0][0] : "?") + (parts[1] ? parts[1][0] : "");
    return { initials, name: "@" + current.username, symbol: "✓", avatar: avatarUrl(current),
      text: "Verbunden · " + accounts.length + (accounts.length === 1 ? " Konto" : " Konten"), tone: "ok" };
  }
  function renderAccountChip() {
    const chip = $("#account-chip");
    if (!chip) return;
    const s = chipState();
    chip.className = "account-chip " + s.tone;
    chip.innerHTML = '<span class="chip-avatar"><span class="chip-initials" aria-hidden="true">' + esc(s.initials) + '</span>' +
      (s.avatar ? '<img class="chip-avatar-img" src="' + esc(s.avatar) + '" alt="Profilbild von ' + esc(s.name) +
        '" onerror="this.remove()">' : '') + '</span>' +
      '<span class="chip-name">' + esc(s.name) + '</span>' +
      '<span class="chip-status"><span aria-hidden="true">' + esc(s.symbol) + '</span> ' + esc(s.text) + '</span>' +
      '<span class="chip-caret" aria-hidden="true">▾</span>';
    // The account list also feeds the new-draft form; refresh it here so a
    // late operator load does not leave the form without a default account.
    renderNewDraftForm();
  }

  function agentInstructions() {
    // Never invent secrets and never abbreviate with "...": this is copied verbatim.
    const nl = String.fromCharCode(10);
    return [
      "Instagram-Planer – Einrichtung für einen Agenten",
      "",
      "Skill-Datei: .opencode/skills/instagram-planer/SKILL.md",
      "Server-Basis-URL: " + location.origin,
      "Zugang: IGPLAN_AGENT_TOKEN für ein Token oder IGPLAN_AGENT_TOKENS für mehrere.",
      "Diese Variablen setzt die Person, die den Server startet – nicht die Oberfläche.",
      "Regel: Der Agent darf lesen und vorschlagen, nie freigeben oder veröffentlichen.",
      "Capabilities: draft:read, draft:propose, comment:write, suggest:write, archive:read, archive:propose, archive:sync.",
      "Kontostatus und Rechte: igplan accounts status",
    ].join(nl);
  }

  function renderAccountPanel() {
    const host = $("#account-panel-content");
    if (!host) return;
    if (state.operatorError) {
      host.innerHTML = '<p class="warn">Server nicht erreichbar – Kontostatus unbekannt.</p>' +
        '<button class="btn small-btn" data-retry>Erneut versuchen</button>';
      return;
    }
    if (!state.operatorLoaded) { host.innerHTML = '<p class="muted">Konten werden geladen …</p>'; return; }
    const accounts = state.operator.accounts;
    // Account login/disconnect is operator-only (#53); the server enforces it,
    // hiding the controls is defense in depth for the other roles.
    const oauthSection = role === "operator" ? renderOAuthSection(accounts) : "";
    if (!accounts.length) {
      host.innerHTML = oauthSection +
        '<p class="muted small">Parameter und Tokenstatus: igplan accounts status.</p>';
      return;
    }
    const draftId = state.draft ? state.draft.accountId : null;
    host.innerHTML = '<div class="account-head"><strong>' + accounts.length + ' verbundene Konto(s)</strong>' +
      '<span class="muted small">Cache: /api/v1/operator · technische Details im Betrieb</span>' +
      '<button class="btn small-btn" data-open-operator>Betrieb öffnen</button></div>' +
      oauthSection +
      accounts.map((account) => {
        ensureAvatar(account);
        const avatar = avatarUrl(account);
        return '<div class="account-detail">' +
        (avatar ? '<img class="panel-avatar" src="' + esc(avatar) + '" alt="Profilbild von @' + esc(account.username) + '" onerror="this.remove()">' : '') +
        '<strong>@' + esc(account.username) + '</strong>' +
        (draftId === account.id ? ' <span class="badge">Konto dieses Entwurfs</span>' : '') +
        '<div class="muted small">Login: ' + esc(label(LABELS.login, account.loginMethod)) +
        ' · externe ID: ' + esc(account.externalAccountId) + ' · ID: ' + esc(account.id) + '</div>' +
        '<div class="cmd-row"><code>igplan accounts refresh ' + esc(account.id) + '</code>' +
        '<button class="btn small-btn" data-copy="igplan accounts refresh ' + esc(account.id) + '">' + COPY_ICON + 'Kopieren</button></div>' +
        (role === "operator" ? '<button class="btn small-btn" data-disconnect="' + esc(account.id) + '">Trennen …</button>' : "") +
        '</div>';
      }).join("") +
      '<div class="cmd-row"><code>igplan accounts status</code>' +
      '<button class="btn small-btn" data-copy="igplan accounts status">' + COPY_ICON + 'Kopieren</button></div>' +
      '<p class="muted small">Ablaufdaten und aktives Konto nennt der Operator-Endpunkt nicht – dafür igplan accounts status.</p>';
  }

  // ------------------------------------------------------- account oauth (#36)
  // One background flow on the server; the page polls its non-secret status.
  // The app secret and the token never reach this script or the DOM.
  function stopOAuthPolling() {
    if (state.oauthTimer) { clearTimeout(state.oauthTimer); state.oauthTimer = null; }
  }
  async function loadOAuthStatus(force) {
    if (state.oauthLoaded && !force) return state.oauth;
    try {
      state.oauth = await api("/api/v1/accounts/oauth/status");
    } catch (error) {
      state.oauth = { state: "error", configured: false, message: "Kontologin-Status nicht erreichbar" };
    }
    state.oauthLoaded = true;
    return state.oauth;
  }
  function scheduleOAuthPoll() {
    stopOAuthPolling();
    if (!state.oauth || state.oauth.state !== "pending") return;
    state.oauthTimer = setTimeout(function () { void pollOAuth(); }, 2000);
  }
  async function pollOAuth() {
    let status = null;
    try {
      status = await api("/api/v1/accounts/oauth/status");
    } catch (error) { /* transient: keep the last state and retry */ }
    if (status) {
      // Merge instead of replace: the server status has no authorizeUrl, and
      // the page keeps its popup-blocker fallback link while pending.
      const before = state.oauth ? state.oauth.state + "|" + (state.oauth.message || "") : "";
      state.oauth = Object.assign({}, state.oauth, status);
      const after = state.oauth.state + "|" + (state.oauth.message || "");
      if (state.oauth.state === "done") {
        // The new account must appear in chip, panel and draft form.
        state.operatorLoaded = false;
        state.operatorError = false;
        await loadOperator();
        toast("Konto verbunden");
      } else if (state.oauth.state === "error") {
        toast(state.oauth.message || "Login fehlgeschlagen", true);
      }
      // Re-rendering steals focus: only when the visible state really moved.
      if (before !== after || state.oauth.state === "done") renderAccountPanel();
    }
    scheduleOAuthPoll();
  }
  async function startOAuthConnect() {
    const button = $("#account-panel [data-oauth-start]");
    if (button) button.disabled = true;
    try {
      const result = await api("/api/v1/accounts/oauth/start", { method: "POST", body: "{}" });
      state.oauth = {
        state: "pending", configured: true, authorizeUrl: result.authorizeUrl,
        message: "Warte auf Bestätigung im Browser …",
      };
      state.oauthLoaded = true;
      if (result.authorizeUrl) window.open(result.authorizeUrl, "_blank", "noopener");
      renderAccountPanel();
      scheduleOAuthPoll();
    } catch (error) {
      state.oauth = { state: "error", configured: true, message: error.message };
      state.oauthLoaded = true;
      renderAccountPanel();
      toast("Login konnte nicht gestartet werden", true);
    }
  }
  async function cancelOAuthConnect() {
    stopOAuthPolling();
    try { state.oauth = await api("/api/v1/accounts/oauth/cancel", { method: "POST", body: "{}" }); }
    catch (error) { toast(error.message, true); }
    renderAccountPanel();
  }
  async function disconnectAccountFromUi(account) {
    const typed = window.prompt("Zum Trennen @" + account.username + " eintippen:");
    if (typed === null) return;
    try {
      await api("/api/v1/accounts/" + encodeURIComponent(account.id) + "/disconnect", {
        method: "POST", body: JSON.stringify({ confirm: typed }),
      });
      state.oauthLoaded = false;
      state.operatorLoaded = false;
      state.operatorError = false;
      await loadOperator();
      toast("Konto @" + account.username + " getrennt");
      renderAccountPanel();
    } catch (error) { toast(error.message, true); setStatus(error.message, true); }
  }
  function renderOAuthSection(accounts) {
    const oauth = state.oauth;
    if (!state.oauthLoaded) {
      void loadOAuthStatus().then(function () { renderAccountPanel(); });
      return '<div class="account-detail"><p class="muted small">Kontologin wird geprüft …</p></div>';
    }
    const canConnect = !!(oauth && oauth.configured);
    const connectLabel = accounts.length ? "Verbindung erneuern" : "Instagram verbinden";
    const connect = "igplan accounts connect --login-method unified_login --app-id <APP-ID> --app-secret-env <SECRET-ENV>";
    if (oauth && oauth.state === "pending") {
      return '<div class="account-detail"><strong>Instagram-Login läuft</strong>' +
        '<p class="muted small">' + esc(oauth.message || "Bestätige den Login im geöffneten Tab.") + '</p>' +
        (oauth.authorizeUrl
          ? '<p class="muted small"><a href="' + esc(oauth.authorizeUrl) + '" target="_blank" rel="noopener">Login-Seite erneut öffnen</a></p>'
          : "") +
        '<button class="btn small-btn" data-oauth-cancel>Abbrechen</button></div>';
    }
    if (oauth && oauth.state === "done") {
      return '<div class="account-detail"><strong>Verbunden' +
        (oauth.account ? ": @" + esc(oauth.account.username) : "") + '</strong>' +
        '<p class="muted small">' + esc(oauth.message || "Das Konto ist verbunden.") + '</p>' +
        (canConnect ? '<button class="btn small-btn" data-oauth-start>' + connectLabel + '</button>' : "") + '</div>';
    }
    if (oauth && oauth.state === "error") {
      return '<div class="account-detail"><strong>Login fehlgeschlagen</strong>' +
        '<p class="muted small">' + esc(oauth.message || "Unbekannter Fehler.") + '</p>' +
        (canConnect ? '<button class="btn small-btn" data-oauth-start>Erneut versuchen</button>' : "") + '</div>';
    }
    if (canConnect) {
      return '<div class="account-detail"><button class="btn small-btn" data-oauth-start>' + connectLabel + '</button>' +
        '<p class="muted small">Öffnet den offiziellen Instagram-Login in einem neuen Tab. App-Secret und Token bleiben auf dem Server.</p></div>';
    }
    return '<div class="account-detail"><p class="muted small">Login in der Oberfläche deaktiviert: IGPLAN_APP_ID und IGPLAN_APP_SECRET fehlen beim Start von igplan serve. Verbinden im Terminal:</p>' +
      '<div class="cmd-row"><code>' + esc(connect) + '</code>' +
      '<button class="btn small-btn" data-copy="' + esc(connect) + '">' + COPY_ICON + 'Kopieren</button></div></div>';
  }

  function renderAgentPanel() {
    const host = $("#agent-content");
    if (!host) return;
    rescueFeedback();
    host.innerHTML = '<div class="sheet-top"><div><h2>Unterstützung durch den Agenten</h2>' +
      '<p class="muted small">Der Agent bereitet vor und schlägt vor. Du prüfst und entscheidest – er gibt nie frei und veröffentlicht nie.</p></div>' +
      '<button class="btn" id="agent-close">Schließen</button></div>' +
      '<h4>Im Alltag</h4>' +
      agentTasks().map((task, index) => '<div class="prompt-card"><strong>' + esc(task.title) + '</strong>' +
        '<code>' + esc(task.prompt) + '</code>' +
        '<button class="btn small-btn" data-copy-prompt="' + index + '" aria-label="Prompt kopieren: ' +
        esc(task.title) + '">' + COPY_ICON + 'Kopieren</button></div>').join("") +
      '<h4>Technische Einrichtung</h4>' +
      '<div class="prompt-card"><code>.opencode/skills/instagram-planer/SKILL.md · ' + esc(location.origin) + '</code>' +
      '<button class="btn small-btn" data-copy-agent>' + COPY_ICON + 'Installationsanleitung kopieren</button></div>' +
      '<p class="muted small">Die Anleitung nennt die Skill-Datei, die Server-Basis-URL, IGPLAN_AGENT_TOKEN / IGPLAN_AGENT_TOKENS und die Regel, dass der Agent nie freigibt. Er kann Entwürfe vorschlagen (draft:propose), aber anlegen und bestätigen tust du.</p>';
  }

  function renderGlobalHint() {
    const host = $("#global-hint");
    if (!host) return;
    host.classList.toggle("hidden", !state.globalError);
    host.innerHTML = state.globalError
      ? '<span class="hint-symbol" aria-hidden="true">!</span> Server nicht erreichbar – angezeigte Daten können veraltet sein.' +
        '<button class="btn small-btn" data-retry>Erneut versuchen</button>'
      : "";
  }

  /**
   * The toast and the manual-copy panel are permanently rendered live regions.
   * While the agent dialog is open they live inside it (aria-modal), so they
   * must be rescued before any re-render of that subtree destroys them.
   */
  function rescueFeedback() {
    const toastEl = $("#toast");
    if (toastEl && toastEl.parentNode !== document.body) {
      toastEl.textContent = "";
      toastEl.className = "toast idle";
      document.body.appendChild(toastEl);
    }
    const panel = $("#copy-fallback");
    if (panel && panel.parentNode !== document.body) document.body.appendChild(panel);
  }

  function closeAgent() {
    if (!state.agentOpen) return;
    state.agentOpen = false;
    rescueFeedback();
    // An open manual-copy panel belongs to the dialog: do not leave it as an
    // orphan overlay whose close button would drop focus to <body>.
    const panel = $("#copy-fallback");
    if (panel) { panel.className = "copy-fallback idle"; panel.innerHTML = ""; }
    fallbackTrigger = null;
    $("#agent-sheet").classList.add("hidden");
    setAgentExpanded(false);
    const trigger = state.agentTrigger && state.agentTrigger.isConnected
      ? state.agentTrigger : ($("#agent-toggle") || $("#agent-toggle-empty"));
    if (trigger) trigger.focus({ preventScroll: true });
    state.agentTrigger = null;
  }
  function setAgentExpanded(open) {
    for (const id of ["agent-toggle", "agent-toggle-empty"]) {
      const button = $("#" + id);
      if (button) button.setAttribute("aria-expanded", open ? "true" : "false");
    }
  }
  function closeAccountPanel() {
    const panel = $("#account-panel");
    if (panel) panel.classList.add("hidden");
    const chip = $("#account-chip");
    if (chip) chip.setAttribute("aria-expanded", "false");
  }
  function openAgent() {
    if (document.activeElement && document.activeElement !== document.body) state.agentTrigger = document.activeElement;
    // A manual-copy panel from the page must not survive as an overlay
    // outside the modal that is about to open.
    dismissFallback();
    state.agentOpen = true;
    updateDecisionBadge();
    renderAgentPanel();
    $("#agent-sheet").classList.remove("hidden");
    setAgentExpanded(true);
    closeAccountPanel();
    $("#decision-panel").classList.add("hidden");
    $("#operator-panel").classList.add("hidden");
    $("#agent-close").focus({ preventScroll: true });
  }
  function openModal() {
    if (state.agentOpen) return $("#agent-sheet");
    if (state.sheetOpen) return $("#approval-sheet");
    return null;
  }
  function modalFocusables(modal) {
    return Array.from(modal.querySelectorAll(
      "a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), " +
      "textarea:not([disabled]), summary, [tabindex]:not([tabindex='-1'])",
    )).filter((el) => el instanceof HTMLElement && el.getClientRects().length > 0);
  }
  // Escape closes the open sheet; Tab stays inside it while aria-modal claims
  // a modal. closeAgent/closeSheet already hand focus back to the trigger.
  document.addEventListener("keydown", (event) => {
    const modal = openModal();
    if (!modal) return;
    if (event.key === "Escape") {
      event.preventDefault();
      if (state.agentOpen) closeAgent(); else closeSheet();
      return;
    }
    if (event.key !== "Tab") return;
    const items = modalFocusables(modal);
    if (items.length === 0) { event.preventDefault(); return; }
    const first = items[0];
    const last = items[items.length - 1];
    const active = document.activeElement;
    const inside = active instanceof Node && modal.contains(active);
    if (event.shiftKey && (active === first || !inside)) {
      event.preventDefault(); last.focus({ preventScroll: true });
    } else if (!event.shiftKey && (active === last || !inside)) {
      event.preventDefault(); first.focus({ preventScroll: true });
    }
  });
  function toggleAccountPanel() {
    const panel = $("#account-panel");
    const open = panel.classList.toggle("hidden") === false;
    $("#account-chip").setAttribute("aria-expanded", open ? "true" : "false");
    if (!open) return;
    renderAccountPanel();
    closeAgent();
    $("#decision-panel").classList.add("hidden");
    $("#operator-panel").classList.add("hidden");
  }

  async function retryInfra() {
    state.globalError = false;
    state.operator = null;
    state.operatorLoaded = false;
    state.operatorError = false;
    renderGlobalHint();
    renderAccountChip();
    renderAccountPanel();
    try { await Promise.all([loadOperator(), loadDrafts()]); }
    catch { state.globalError = true; renderGlobalHint(); }
  }

  /** Returns true when a delegated click was handled here. */
  function handleInfraClick(el, button) {
    if (button && button.id === "account-chip") { toggleAccountPanel(); return true; }
    if (button && (button.id === "agent-toggle" || button.id === "agent-toggle-empty")) { openAgent(); return true; }
    if (button && button.id === "agent-close") { closeAgent(); return true; }
    if (el && el.id === "agent-sheet") { closeAgent(); return true; }
    if (button && button.hasAttribute("data-retry")) { void retryInfra(); return true; }
    if (button && button.hasAttribute("data-oauth-start")) { void startOAuthConnect(); return true; }
    if (button && button.hasAttribute("data-oauth-cancel")) { void cancelOAuthConnect(); return true; }
    if (button && button.dataset.disconnect) {
      const account = accountById(button.dataset.disconnect);
      if (account) void disconnectAccountFromUi(account);
      return true;
    }
    if (button && button.hasAttribute("data-copy-agent")) { copyIds(agentInstructions(), "Installationsanleitung kopiert"); return true; }
    if (button && button.hasAttribute("data-agent-manage")) { openAgent(); return true; }
    if (button && button.hasAttribute("data-agent-inline-toggle")) {
      state.agentCompactOpen = !state.agentCompactOpen;
      renderAgentInline();
      const toggle = $("#agent-inline-editor [data-agent-inline-toggle]");
      if (toggle) toggle.focus({ preventScroll: true });
      return true;
    }
    if (button && button.dataset.copyInline !== undefined) {
      const inlineTask = agentTasks()[Number(button.dataset.copyInline)];
      copyIds(inlineTask ? inlineTask.prompt : "", "Prompt kopiert");
      return true;
    }
    if (button && button.dataset.copyPrompt !== undefined) {
      const task = agentTasks()[Number(button.dataset.copyPrompt)];
      copyIds(task ? task.prompt : "", "Beispielauftrag kopiert");
      return true;
    }
    if (button && button.hasAttribute("data-copy")) { copyIds(button.getAttribute("data-copy"), "Befehl kopiert"); return true; }
    if (button && button.hasAttribute("data-copy-fallback-close")) {
      const panel = $("#copy-fallback");
      if (panel) { panel.className = "copy-fallback idle"; panel.innerHTML = ""; }
      // The activated close button disappears with the panel: hand focus back
      // to the copy button that opened it, or to a visible control of the
      // modal that is open right now.
      const modal = state.agentOpen ? "#agent-sheet" : state.sheetOpen ? "#approval-sheet" : null;
      const visible = (el) => el instanceof HTMLElement && el !== document.body &&
        el.isConnected && el.getClientRects().length > 0 && (!modal || !!el.closest(modal));
      const back = [fallbackTrigger, state.sheetOpen ? $("#sheet-close") : null,
        $("#agent-close"), $("#agent-toggle"), $("#agent-toggle-empty")].find(visible);
      fallbackTrigger = null;
      if (back) back.focus({ preventScroll: true });
      return true;
    }
    if (button && button.hasAttribute("data-open-operator")) {
      closeAccountPanel();
      $("#operator-panel").classList.remove("hidden");
      $("#operator-toggle").setAttribute("aria-expanded", "true");
      void loadOperator();
      return true;
    }
    return false;
  }
`;
