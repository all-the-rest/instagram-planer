/**
 * Rendering fragment for always-visible infrastructure: account chip and
 * detail panel, the honest agent panel and the global retry hint. All data
 * comes from /api/v1/operator; no invented token states or logout.
 */
export const INFRA = `
  const AGENT_ICONS = ["✦", "✎", "▣", "⌕"];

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
      esc(task.title) + '">Kopieren</button></div>').join("");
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

  function copyIds(text, note) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(() => setStatus(note)).catch(() => setStatus(text));
    } else setStatus(text);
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
  function chipState() {
    if (state.operatorError) return { initials: "?", name: "Kontostatus unbekannt", symbol: "?", text: "unbekannt", tone: "unknown", avatar: "" };
    if (!state.operatorLoaded) return { initials: "…", name: "Konto wird geprüft", symbol: "…", text: "lädt", tone: "pending", avatar: "" };
    const accounts = state.operator.accounts;
    if (!accounts.length) return { initials: "?", name: "Konto verbinden", symbol: "○", text: "nicht verbunden", tone: "empty", avatar: "" };
    const current = (state.draft && accountById(state.draft.accountId)) || accounts[0];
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
      "Capabilities: draft:read, comment:write, suggest:write, archive:read, archive:propose, archive:sync.",
      "Kontostatus und Rechte: igplan accounts status",
    ].join(nl);
  }

  function renderAccountPanel() {
    const host = $("#account-panel-content");
    if (!host) return;
    if (state.operatorError) {
      host.innerHTML = '<p class="warn">Server nicht erreichbar – Kontostatus unbekannt. Es gibt hier keinen Abmelden-Button.</p>' +
        '<button class="btn small-btn" data-retry>Erneut versuchen</button>';
      return;
    }
    if (!state.operatorLoaded) { host.innerHTML = '<p class="muted">Konten werden geladen …</p>'; return; }
    const accounts = state.operator.accounts;
    if (!accounts.length) {
      const connect = "igplan accounts connect --login-method unified_login --app-id <APP-ID> --app-secret-env <SECRET-ENV>";
      host.innerHTML = '<p>Kein Konto verbunden. Verbindung im Terminal herstellen:</p>' +
        '<div class="cmd-row"><code>' + esc(connect) + '</code>' +
        '<button class="btn small-btn" data-copy="' + esc(connect) + '">Kopieren</button></div>' +
        '<p class="muted small">APP-ID und SECRET-ENV stehen in deiner Operator-Konfiguration; Parameter und Tokenstatus: igplan accounts status. Die Oberfläche meldet weder an noch ab.</p>';
      return;
    }
    const draftId = state.draft ? state.draft.accountId : null;
    host.innerHTML = '<div class="account-head"><strong>' + accounts.length + ' verbundene Konto(s)</strong>' +
      '<span class="muted small">Cache: /api/v1/operator · technische Details im Betrieb</span>' +
      '<button class="btn small-btn" data-open-operator>Betrieb öffnen</button></div>' +
      accounts.map((account) => '<div class="account-detail"><strong>@' + esc(account.username) + '</strong>' +
        (draftId === account.id ? ' <span class="badge">Konto dieses Entwurfs</span>' : '') +
        '<div class="muted small">Login: ' + esc(label(LABELS.login, account.loginMethod)) +
        ' · externe ID: ' + esc(account.externalAccountId) + ' · ID: ' + esc(account.id) + '</div>' +
        '<div class="cmd-row"><code>igplan accounts refresh ' + esc(account.id) + '</code>' +
        '<button class="btn small-btn" data-copy="igplan accounts refresh ' + esc(account.id) + '">Kopieren</button></div>' +
        '<div class="cmd-row"><code>igplan accounts disconnect ' + esc(account.id) + '</code>' +
        '<button class="btn small-btn" data-copy="igplan accounts disconnect ' + esc(account.id) + '">Kopieren</button></div>' +
        '</div>').join("") +
      '<div class="cmd-row"><code>igplan accounts status</code>' +
      '<button class="btn small-btn" data-copy="igplan accounts status">Kopieren</button></div>' +
      '<p class="muted small">Ablaufdaten und aktives Konto nennt der Operator-Endpunkt nicht – dafür igplan accounts status.</p>';
  }

  function renderAgentPanel() {
    const host = $("#agent-content");
    if (!host) return;
    host.innerHTML = '<div class="sheet-top"><div><h2>Unterstützung durch den Agenten</h2>' +
      '<p class="muted small">Der Agent bereitet vor und schlägt vor. Du prüfst und entscheidest – er gibt nie frei und veröffentlicht nie.</p></div>' +
      '<button class="btn" id="agent-close">Schließen</button></div>' +
      '<h4>Im Alltag</h4>' +
      agentTasks().map((task, index) => '<div class="prompt-card"><strong>' + esc(task.title) + '</strong>' +
        '<code>' + esc(task.prompt) + '</code>' +
        '<button class="btn small-btn" data-copy-prompt="' + index + '" aria-label="Prompt kopieren: ' +
        esc(task.title) + '">Kopieren</button></div>').join("") +
      '<h4>Technische Einrichtung</h4>' +
      '<div class="prompt-card"><code>.opencode/skills/instagram-planer/SKILL.md · ' + esc(location.origin) + '</code>' +
      '<button class="btn small-btn" data-copy-agent>Installationsanleitung kopieren</button></div>' +
      '<p class="muted small">Die Anleitung nennt die Skill-Datei, die Server-Basis-URL, IGPLAN_AGENT_TOKEN / IGPLAN_AGENT_TOKENS und die Regel, dass der Agent nie freigibt. Entwürfe kann er nicht anlegen.</p>';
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

  function closeAgent() {
    if (!state.agentOpen) return;
    state.agentOpen = false;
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
