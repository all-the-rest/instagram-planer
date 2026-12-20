/**
 * Agent proposal inbox (#55). A proposal is not a draft: it is rendered only
 * here and the human decides whether it becomes a draft. German UI labels,
 * English identifiers.
 */
export const PROPOSALS = `
  function proposalFormatLabel(format) {
    return LABELS.format[format] || format;
  }

  function renderProposals() {
    const host = $("#proposal-host");
    if (!host) return;
    const proposals = state.proposals || [];
    if (!proposals.length) { host.innerHTML = ""; return; }
    host.innerHTML = '<section class="proposal-panel" aria-label="Vorschläge des Agenten">' +
      '<div class="proposal-head"><h3>Vorschläge des Agenten</h3>' +
      '<span class="muted small">Vorbereitet, noch kein Entwurf – du bestätigst.</span></div>' +
      proposals.map((proposal) => {
        const cover = (proposal.assetIds || [])[0];
        const image = cover
          ? '<img class="proposal-cover" src="' + previewUrl(cover) + '" alt="" loading="lazy">'
          : '<span class="thumb-empty">kein Bild</span>';
        const extra = (proposal.assetIds || []).length > 1
          ? '<span class="muted small">+' + (proposal.assetIds.length - 1) + ' weitere</span>' : '';
        const schedule = proposal.scheduleLocal
          ? '<span class="muted small">Terminvorschlag: ' + esc(proposal.scheduleLocal) + '</span>' : '';
        const source = proposal.sourceRef
          ? '<span class="muted small">Quelle: ' + esc(proposal.sourceRef) + '</span>' : '';
        return '<article class="proposal-card">' +
          '<div class="proposal-media">' + image + extra + '</div>' +
          '<div class="proposal-body">' +
            '<strong>' + esc(proposal.caption || "Ohne Caption") + '</strong>' +
            '<span class="muted small">' + esc(proposalFormatLabel(proposal.format)) + ' · ' +
              (proposal.accountId ? 'Konto gewählt' : 'Kein Konto') + ' · Agent ' +
              esc(String(proposal.agentId || "").slice(0, 10)) + '</span>' +
            schedule + source +
          '</div>' +
          '<div class="proposal-actions">' +
            '<button class="btn primary small-btn" data-proposal-confirm="' + esc(proposal.id) + '">Als Entwurf übernehmen</button>' +
            '<button class="btn ghost small-btn" data-proposal-reject="' + esc(proposal.id) + '">Verwerfen</button>' +
          '</div></article>';
      }).join("") + '</section>';
  }

  async function loadProposals() {
    const data = await api("/api/v1/draft-proposals?status=open");
    state.proposals = data.proposals || [];
    renderProposals();
  }

  document.addEventListener("click", async (event) => {
    const button = event.target && typeof event.target.closest === "function"
      ? event.target.closest("button[data-proposal-confirm],button[data-proposal-reject]") : null;
    if (!button) return;
    const confirmId = button.dataset.proposalConfirm;
    const rejectId = button.dataset.proposalReject;
    const id = confirmId || rejectId;
    if (!id) return;
    button.disabled = true;
    try {
      if (confirmId) {
        const draft = await api("/api/v1/draft-proposals/" + encodeURIComponent(id) + "/confirm", { method: "POST" });
        toast("Vorschlag als Entwurf übernommen");
        await loadDrafts();
        await openDraft(draft.id);
      } else {
        await api("/api/v1/draft-proposals/" + encodeURIComponent(id) + "/reject", { method: "POST" });
        toast("Vorschlag verworfen");
        await loadProposals();
      }
    } catch (error) {
      setStatus(error.message, true);
      toast(error.message, true);
      button.disabled = false;
    }
  });
`;
