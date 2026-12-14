// Milestone 2: POST 555 CMR 3.00 Regulatory Review Workspace UI.
// Concatenated into global scope by build.py; all symbols prefixed with pr / postReview.

const prState = {
  subtab: 'baselines', // 'baselines' | 'drafts' | 'compare' | 'rule-lab' | 'approval'
  workspaceId: null,
  baselines: [],
  selectedBaselineId: null,
  baselineDetail: null,
  baselineDiff: null,
  drafts: [],
  selectedDraftId: null,
  draftDetail: null,
  revisions: [],
  reviewItems: null,
  redlineMode: 'redline', // 'redline' | 'clean'
  compareResult: null,
  compareLeft: 'baseline',
  compareRightDraftId: null,
  ruleLabScenarios: [],
  ruleLabCompare: null,
  ruleLabDraftIds: [],
  approvalStatus: null,
  exportsList: [],
  selectedProvisionUid: null,
  liveEditProvisionUid: null,
  presenceEditors: [],
  collabStatus: 'disconnected',
  collabServerSeq: 0,
  collabError: '',
  liveProvisions: null,
  lastFeedback: null, // { kind: 'status' | 'error', text: string }
  routeKey: '',
};

function resetPostReviewState(opts = {}) {
  if (typeof disconnectCollab === 'function') disconnectCollab();
  prState.subtab = opts.keepSubtab ? prState.subtab : 'baselines';
  prState.workspaceId = opts.workspaceId !== undefined ? opts.workspaceId : null;
  prState.baselines = [];
  prState.selectedBaselineId = null;
  prState.baselineDetail = null;
  prState.baselineDiff = null;
  prState.drafts = [];
  prState.selectedDraftId = null;
  prState.draftDetail = null;
  prState.revisions = [];
  prState.reviewItems = null;
  prState.redlineMode = 'redline';
  prState.compareResult = null;
  prState.compareLeft = 'baseline';
  prState.compareRightDraftId = null;
  prState.ruleLabScenarios = [];
  prState.ruleLabCompare = null;
  prState.ruleLabDraftIds = [];
  prState.approvalStatus = null;
  prState.exportsList = [];
  prState.selectedProvisionUid = null;
  prState.liveEditProvisionUid = null;
  prState.presenceEditors = [];
  prState.collabStatus = 'disconnected';
  prState.collabServerSeq = 0;
  prState.collabError = '';
  prState.liveProvisions = null;
  prState.lastFeedback = null;
  prState.routeKey = '';
}

function prEsc(val) {
  return String(val ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function prTokenizeWords(text) {
  const str = String(text ?? '');
  if (!str) return [];
  return str.match(/\s+|[A-Za-z0-9_'-]+|[^\sA-Za-z0-9_'-]/g) || [];
}

function prDiffWords(oldText, newText) {
  const a = prTokenizeWords(oldText);
  const b = prTokenizeWords(newText);
  let prefix = 0;
  const minLen = Math.min(a.length, b.length);
  while (prefix < minLen && a[prefix] === b[prefix]) prefix += 1;
  let suffix = 0;
  while (suffix < minLen - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) {
    suffix += 1;
  }
  const aMid = a.slice(prefix, a.length - suffix);
  const bMid = b.slice(prefix, b.length - suffix);
  const n = aMid.length;
  const m = bMid.length;
  const rawOps = [];
  for (let i = 0; i < prefix; i += 1) rawOps.push({ type: 'equal', value: a[i] });

  if (n === 0 && m > 0) {
    rawOps.push({ type: 'insert', value: bMid.join('') });
  } else if (m === 0 && n > 0) {
    rawOps.push({ type: 'delete', value: aMid.join('') });
  } else if (n > 0 && m > 0) {
    if (n + m > 1200) {
      rawOps.push({ type: 'delete', value: aMid.join('') });
      rawOps.push({ type: 'insert', value: bMid.join('') });
    } else {
      const dp = Array.from({ length: n + 1 }, () => new Int32Array(m + 1));
      for (let i = n - 1; i >= 0; i -= 1) {
        for (let j = m - 1; j >= 0; j -= 1) {
          dp[i][j] = aMid[i] === bMid[j] ? 1 + dp[i + 1][j + 1] : Math.max(dp[i + 1][j], dp[i][j + 1]);
        }
      }
      let i = 0;
      let j = 0;
      while (i < n && j < m) {
        if (aMid[i] === bMid[j]) {
          rawOps.push({ type: 'equal', value: aMid[i] });
          i += 1;
          j += 1;
        } else if (dp[i + 1][j] >= dp[i][j + 1]) {
          rawOps.push({ type: 'delete', value: aMid[i] });
          i += 1;
        } else {
          rawOps.push({ type: 'insert', value: bMid[j] });
          j += 1;
        }
      }
      while (i < n) rawOps.push({ type: 'delete', value: aMid[i++] });
      while (j < m) rawOps.push({ type: 'insert', value: bMid[j++] });
    }
  }

  for (let i = a.length - suffix; i < a.length; i += 1) rawOps.push({ type: 'equal', value: a[i] });

  const coalesced = [];
  let dels = '';
  let ins = '';
  const flush = () => {
    if (dels) {
      coalesced.push({ type: 'delete', value: dels });
      dels = '';
    }
    if (ins) {
      coalesced.push({ type: 'insert', value: ins });
      ins = '';
    }
  };
  for (const op of rawOps) {
    if (op.type === 'equal') {
      flush();
      if (coalesced.length && coalesced[coalesced.length - 1].type === 'equal') {
        coalesced[coalesced.length - 1].value += op.value;
      } else if (op.value) {
        coalesced.push({ type: 'equal', value: op.value });
      }
    } else if (op.type === 'delete') {
      dels += op.value;
    } else if (op.type === 'insert') {
      ins += op.value;
    }
  }
  flush();
  return coalesced;
}

function prRenderAccessibleRedline(oldText, newText) {
  const tokens = prDiffWords(oldText, newText);
  return tokens
    .map((t) => {
      const safe = prEsc(t.value);
      if (t.type === 'insert') {
        return `<ins class="lex-ins" aria-label="${prEsc('Added: ' + t.value)}"><span class="sr-only">Added: </span>${safe}</ins>`;
      }
      if (t.type === 'delete') {
        return `<del class="lex-del" aria-label="${prEsc('Deleted: ' + t.value)}"><span class="sr-only">Deleted: </span>${safe}</del>`;
      }
      return safe;
    })
    .join('');
}

function prFormatDate(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? prEsc(String(iso)) : prEsc(d.toLocaleString());
}

function prActiveWorkspace() {
  if (prState.workspaceId) {
    const found = (authState.workspaces || []).find((w) => w.id === prState.workspaceId);
    if (found) return found;
  }
  const active = typeof activeWorkspaceObj === 'function' ? activeWorkspaceObj() : null;
  if (active) prState.workspaceId = active.id;
  return active;
}

function prCapabilities(ws) {
  const caps = (ws && ws.effectiveCapabilities) || {};
  return {
    review: Boolean(caps.review),
    drafting: Boolean(caps.amendment_drafting),
    approval: Boolean(caps.approval),
    admin: Boolean(caps.admin),
  };
}

function prSetFeedback(kind, text) {
  prState.lastFeedback = text ? { kind, text } : null;
}

function prParseRoute(hash) {
  const parts = String(hash || 'post-review').split('/').filter(Boolean);
  // parts[0] === 'post-review'
  if (parts.length <= 1) return { draftId: null, subtab: null };
  const second = parts[1];
  const knownTabs = ['baselines', 'drafts', 'compare', 'rule-lab', 'approval'];
  if (knownTabs.includes(second)) {
    return { draftId: null, subtab: second };
  }
  const third = parts[2];
  return {
    draftId: second,
    subtab: knownTabs.includes(third) ? third : 'drafts',
  };
}

function prEnsureCollabConnected(draftDetail) {
  if (!isSignedIn() || !draftDetail || !draftDetail.draft) return;
  const draft = draftDetail.draft;
  const sess = typeof LexCollabClient !== 'undefined' ? LexCollabClient.getSessionState() : null;
  if (sess && sess.draftId === draft.id && sess.ws && sess.ws.readyState <= 1 && !sess.revoked) {
    return;
  }
  if (typeof connectCollab !== 'function') return;
  prState.collabStatus = 'connecting';
  prState.collabError = '';
  connectCollab({
    draftId: draft.id,
    userId: authState.user.id,
    actorLabel: authState.user.displayName || authState.user.email,
    onSync: (msg, crdtState) => {
      prState.collabStatus = 'connected';
      prState.collabError = '';
      prState.collabServerSeq = (crdtState && crdtState.lastServerSeq) || msg.serverSeq || 0;
      if (Array.isArray(msg.presence)) prState.presenceEditors = msg.presence;
      if (crdtState && typeof LexCollabCrdt !== 'undefined') {
        prState.liveProvisions = LexCollabCrdt.materializeProvisions(crdtState);
      }
      prRenderPresenceAndSyncDom();
    },
    onStateChange: (provisions, crdtState) => {
      prState.liveProvisions = provisions;
      prState.collabServerSeq = (crdtState && crdtState.lastServerSeq) || prState.collabServerSeq;
      prRefreshLiveEditorDom();
    },
    onPresence: (editors) => {
      prState.presenceEditors = Array.isArray(editors) ? editors : [];
      prRenderPresenceAndSyncDom();
    },
    onCheckpointed: () => {
      prSetFeedback('status', 'Collaborative checkpoint saved.');
      if (location.hash.slice(1).startsWith('post-review')) {
        prLoadAndRender().catch(() => {});
      }
    },
    onError: (errMsg) => {
      prState.collabError = (errMsg && errMsg.message) || (errMsg && errMsg.code) || 'Collaboration error';
      if (errMsg && errMsg.code === 'ACCESS_REVOKED') {
        prState.collabStatus = 'revoked';
      }
      prRenderPresenceAndSyncDom();
    },
    onClose: (ev) => {
      if (ev && ev.code === 4003) {
        prState.collabStatus = 'revoked';
        prState.collabError = 'Workspace access revoked or session closed.';
      } else if (prState.collabStatus !== 'revoked') {
        prState.collabStatus = 'reconnecting';
      }
      prRenderPresenceAndSyncDom();
    },
  });
}

function prRenderPresenceAndSyncDom() {
  const bar = document.getElementById('pr-presence-bar');
  if (!bar) return;
  const editorsHtml = (prState.presenceEditors || []).length
    ? prState.presenceEditors
        .map((ed) => {
          const name = prEsc(ed.actorLabel || ed.displayName || 'Editor');
          const provLabel = ed.provisionUid ? ` · @ ${prEsc(String(ed.provisionUid).slice(0, 8))} pos ${Number(ed.cursorOffset) || 0}` : '';
          return `<span class="pr-presence-pill"><span class="pr-presence-dot" aria-hidden="true"></span>${name}${provLabel ? `<span class="pr-cursor-badge">${provLabel}</span>` : ''}</span>`;
        })
        .join('')
    : '<span class="muted">Only you in live room</span>';

  let syncClass = '';
  let syncText = 'Sync idle';
  if (prState.collabStatus === 'connected') {
    syncClass = 'pr-badge-confirmed';
    syncText = `Live synced · seq ${prState.collabServerSeq}`;
  } else if (prState.collabStatus === 'connecting' || prState.collabStatus === 'reconnecting') {
    syncClass = 'pr-badge-pending';
    syncText = prState.collabStatus === 'connecting' ? 'Connecting live sync…' : 'Reconnecting · edits queued locally';
  } else if (prState.collabStatus === 'revoked') {
    syncClass = 'pr-badge-danger';
    syncText = 'Access revoked';
  }

  const sess = typeof LexCollabClient !== 'undefined' ? LexCollabClient.getSessionState() : null;
  const canUndo = Boolean(sess && sess.undoTracker && sess.undoTracker.canUndo());
  const canRedo = Boolean(sess && sess.undoTracker && sess.undoTracker.canRedo());

  bar.innerHTML = `<span class="pr-badge ${syncClass}" id="pr-sync-status" aria-live="polite">${prEsc(syncText)}</span>
    <span class="muted">Active editors:</span>
    ${editorsHtml}
    <span class="pr-row-wrap" style="margin-left:auto">
      <button type="button" class="btn acct-btn" id="pr-undo-btn" ${canUndo ? '' : 'disabled'}>Undo my edit</button>
      <button type="button" class="btn acct-btn" id="pr-redo-btn" ${canRedo ? '' : 'disabled'}>Redo my edit</button>
    </span>
    ${prState.collabError ? `<div class="pr-danger-banner" role="alert" style="flex-basis:100%">${prEsc(prState.collabError)}</div>` : ''}`;

  const undoBtn = document.getElementById('pr-undo-btn');
  const redoBtn = document.getElementById('pr-redo-btn');
  if (undoBtn) {
    undoBtn.onclick = () => {
      if (typeof undoUserEdit === 'function') undoUserEdit();
      prRenderPresenceAndSyncDom();
    };
  }
  if (redoBtn) {
    redoBtn.onclick = () => {
      if (typeof redoUserEdit === 'function') redoUserEdit();
      prRenderPresenceAndSyncDom();
    };
  }
}

function prRefreshLiveEditorDom() {
  const activeEl = document.activeElement;
  const isEditingTextarea = activeEl && activeEl.id === 'pr-live-textarea';
  const list = prState.liveProvisions || [];
  for (const prov of list) {
    const textEl = document.querySelector(`[data-pr-text-uid="${CSS.escape(prov.provisionUid)}"]`);
    if (textEl) {
      if (prState.redlineMode === 'redline') {
        const baseProv = (prState.draftDetail?.baselineProvisions || []).find(
          (b) => b.anchorKey === prov.baselineAnchorKey
        );
        const oldText = prov.status === 'inserted' ? '' : (baseProv ? baseProv.textContent : prov.text);
        const newText = prov.status === 'deleted' ? '' : prov.text;
        textEl.innerHTML = prRenderAccessibleRedline(oldText, newText);
      } else {
        textEl.textContent = prov.status === 'deleted' ? '[Deleted in draft] ' + prov.text : prov.text;
      }
    }
    if (isEditingTextarea && prState.liveEditProvisionUid === prov.provisionUid && activeEl.value !== prov.text) {
      const selStart = activeEl.selectionStart;
      const selEnd = activeEl.selectionEnd;
      activeEl.value = prov.text;
      try {
        activeEl.setSelectionRange(selStart, selEnd);
      } catch {}
    }
  }
  prRenderConflictBannerDom();
  prRenderPresenceAndSyncDom();
}

function prRenderConflictBannerDom() {
  const banner = document.getElementById('pr-conflict-banner');
  if (!banner) return;
  const list = prState.liveProvisions || prState.draftDetail?.liveProvisions || [];
  const conflicted = list.filter((p) => Array.isArray(p.conflictFlags) && p.conflictFlags.length > 0);
  if (!conflicted.length) {
    banner.hidden = true;
    banner.innerHTML = '';
    return;
  }
  banner.hidden = false;
  banner.innerHTML = `<strong>Concurrent edit overlap flagged for reviewer attention</strong>
    <div>${conflicted
      .map(
        (p) =>
          `<span class="pr-badge pr-badge-pending">${prEsc(p.baselineAnchorKey || p.sectionNum || p.provisionUid.slice(0, 8))}: ${prEsc(p.conflictFlags.join(', '))}</span>`
      )
      .join(' ')}</div>`;
}

async function prFetchWorkspaceData() {
  const ws = prActiveWorkspace();
  if (!ws) return;
  const wsId = ws.id;

  const [baseRes, draftRes] = await Promise.all([
    apiRequest('/api/baselines?workspaceId=' + encodeURIComponent(wsId)),
    apiRequest('/api/amendments?workspaceId=' + encodeURIComponent(wsId)),
  ]);
  prState.baselines = baseRes.editions || [];
  prState.drafts = draftRes.drafts || [];

  if (!prState.selectedBaselineId || !prState.baselines.some((b) => b.id === prState.selectedBaselineId)) {
    const latest = prState.baselines.find((b) => b.isLatestApplicable) || prState.baselines[0] || null;
    prState.selectedBaselineId = latest ? latest.id : null;
  }
  if (!prState.selectedDraftId || !prState.drafts.some((d) => d.id === prState.selectedDraftId)) {
    prState.selectedDraftId = prState.drafts[0] ? prState.drafts[0].id : null;
  }

  if (prState.selectedBaselineId) {
    prState.baselineDetail = await apiRequest('/api/baselines/' + encodeURIComponent(prState.selectedBaselineId)).catch(() => null);
  } else {
    prState.baselineDetail = null;
    prState.baselineDiff = null;
    prState.ruleLabScenarios = [];
    prState.ruleLabCompare = null;
    prState.ruleLabDraftIds = [];
  }

  if (!prState.selectedDraftId) {
    prState.draftDetail = null;
    prState.revisions = [];
    prState.reviewItems = null;
    prState.liveProvisions = null;
    prState.approvalStatus = null;
    prState.exportsList = [];
    prState.selectedProvisionUid = null;
    prState.liveEditProvisionUid = null;
  } else if (['drafts', 'approval'].includes(prState.subtab)) {
    const [detail, revs, revItems] = await Promise.all([
      apiRequest('/api/amendments/' + encodeURIComponent(prState.selectedDraftId)),
      apiRequest('/api/amendments/' + encodeURIComponent(prState.selectedDraftId) + '/revisions'),
      apiRequest('/api/amendments/' + encodeURIComponent(prState.selectedDraftId) + '/review-items'),
    ]);
    prState.draftDetail = detail;
    prState.revisions = revs.revisions || [];
    prState.reviewItems = revItems;
    prState.liveProvisions = detail.liveProvisions || (detail.currentRevision && detail.currentRevision.provisions) || [];
    if (!prState.selectedProvisionUid && prState.liveProvisions.length) {
      prState.selectedProvisionUid = prState.liveProvisions[0].provisionUid;
    }
    if (prState.subtab === 'drafts') {
      prEnsureCollabConnected(detail);
    }
  }

  if (prState.subtab === 'approval' && prState.selectedDraftId) {
    const [apStatus, exps] = await Promise.all([
      apiRequest('/api/amendments/' + encodeURIComponent(prState.selectedDraftId) + '/approval-status'),
      apiRequest('/api/amendments/' + encodeURIComponent(prState.selectedDraftId) + '/exports'),
    ]);
    prState.approvalStatus = apStatus;
    prState.exportsList = exps.exports || [];
  }

  if (prState.subtab === 'rule-lab' && prState.selectedBaselineId) {
    const scRes = await apiRequest(
      '/api/rule-lab/scenarios?workspaceId=' +
        encodeURIComponent(wsId) +
        '&baselineEditionId=' +
        encodeURIComponent(prState.selectedBaselineId)
    );
    prState.ruleLabScenarios = scRes.scenarios || [];
    const matchingDrafts = prState.drafts.filter((d) => d.baselineEditionId === prState.selectedBaselineId);
    prState.ruleLabDraftIds = prState.ruleLabDraftIds.filter((id) => matchingDrafts.some((d) => d.id === id));
    if (!prState.ruleLabDraftIds.length && matchingDrafts.length) {
      prState.ruleLabDraftIds = [matchingDrafts[0].id];
    }
    const cmpUrl =
      '/api/rule-lab/compare?workspaceId=' +
      encodeURIComponent(wsId) +
      '&baselineEditionId=' +
      encodeURIComponent(prState.selectedBaselineId) +
      (prState.ruleLabDraftIds.length ? '&draftIds=' + encodeURIComponent(prState.ruleLabDraftIds.join(',')) : '');
    prState.ruleLabCompare = await apiRequest(cmpUrl).catch(() => null);
  }
}

function prRenderSubnav(ws) {
  const tabs = [
    ['baselines', '1. Baselines'],
    ['drafts', '2. Drafts & Review'],
    ['compare', '3. Compare'],
    ['rule-lab', '4. Rule Lab'],
    ['approval', '5. Approval & Export'],
  ];
  const workspaces = authState.workspaces || [];
  const caps = prCapabilities(ws);
  return `<div class="pr-header-bar">
    <div>
      <div class="eyebrow">Massachusetts POST Commission · 555 CMR 3.00</div>
      <h1>POST Regulatory Review Workspace</h1>
      <small class="muted">Private workspace review · Role: <b>${prEsc(ws ? ws.role : 'none')}</b>${caps.drafting ? ' · Drafting' : ''}${caps.review ? ' · Review' : ''}${caps.approval ? ' · Approval' : ''}</small>
    </div>
    <div class="pr-toolbar-group">
      <label class="pr-field-label" style="min-width:220px">Workspace
        <select class="bm-select" id="pr-ws-select">
          ${workspaces
            .map(
              (w) =>
                `<option value="${prEsc(w.id)}" ${ws && w.id === ws.id ? 'selected' : ''}>${prEsc(w.name)} (${prEsc(w.role)})</option>`
            )
            .join('')}
        </select>
      </label>
    </div>
  </div>
  <div class="pr-subnav" role="tablist" aria-label="POST review sections">
    ${tabs
      .map(
        ([id, label]) =>
          `<button type="button" data-pr-tab="${id}" aria-pressed="${prState.subtab === id}">${prEsc(label)}</button>`
      )
      .join('')}
  </div>
  ${
    prState.lastFeedback
      ? `<div class="pr-banner ${prState.lastFeedback.kind === 'error' ? 'pr-danger-banner' : 'pr-manual-banner'}" role="${prState.lastFeedback.kind === 'error' ? 'alert' : 'status'}">${prEsc(prState.lastFeedback.text)}</div>`
      : ''
  }`;
}

function prRenderBaselinesTab(ws) {
  const caps = prCapabilities(ws);
  const canImport = caps.review || caps.admin;
  const editions = prState.baselines || [];
  const detail = prState.baselineDetail;
  const ed = detail && detail.edition;
  const provisions = (detail && detail.provisions) || [];
  const corrections = (detail && detail.corrections) || [];
  const otherEditions = ed ? editions.filter((x) => x.id !== ed.id) : [];

  return `<div class="pr-stack">
    <section class="panel pad pr-stack">
      <div class="row between">
        <h2>Baseline Editions (${editions.length})</h2>
        <span class="muted">Proposed vs effective vs superseded tracking</span>
      </div>
      ${
        editions.length
          ? `<div class="pr-stack">${editions
              .map(
                (item) => `<div class="line between" style="padding:12px 0;flex-wrap:wrap;gap:10px">
                  <div>
                    <b>${prEsc(item.regulationCode)} · ${prEsc(item.editionLabel || item.title)}</b>
                    <div class="pr-row-wrap" style="margin-top:4px">
                      <span class="pr-badge pr-badge-${prEsc(item.ruleStatus)}">${prEsc(item.ruleStatus)}</span>
                      <span class="pr-badge ${item.verificationStatus === 'confirmed' ? 'pr-badge-confirmed' : 'pr-badge-pending'}">${prEsc(item.verificationStatus)}</span>
                      ${item.isLatestApplicable ? '<span class="pr-badge pr-badge-effective">Latest applicable</span>' : ''}
                    </div>
                    <small class="muted">Edition ${prEsc(item.editionDate)} · ${item.pageCount} page(s) · SHA-256 <span class="pr-mono">${prEsc(item.pdfSha256.slice(0, 16))}…</span></small>
                  </div>
                  <div class="pr-row-wrap">
                    <button type="button" class="btn ${prState.selectedBaselineId === item.id ? 'primary' : ''} pr-select-baseline" data-edition-id="${prEsc(item.id)}">Inspect &amp; Verify</button>
                  </div>
                </div>`
              )
              .join('')}</div>`
          : '<p class="muted">No baseline editions imported in this workspace yet.</p>'
      }
    </section>

    ${
      canImport
        ? `<section class="panel pad pr-stack">
            <h2>Import 555 CMR 3.00 Baseline PDF</h2>
            <div class="pr-grid-equal">
              <label class="pr-field-label">Regulation code<input class="bm-input" id="pr-imp-code" value="555 CMR 3.00"></label>
              <label class="pr-field-label">Title<input class="bm-input" id="pr-imp-title" value="555 CMR 3.00: Regulated Agencies, Officers, and Conduct"></label>
              <label class="pr-field-label">Rule status
                <select class="bm-select" id="pr-imp-status">
                  <option value="proposed" selected>proposed</option>
                  <option value="effective">effective</option>
                  <option value="superseded">superseded</option>
                </select>
              </label>
              <label class="pr-field-label">Edition date<input class="bm-input" id="pr-imp-date" type="date" value="2026-09-20"></label>
              <label class="pr-field-label">Edition label<input class="bm-input" id="pr-imp-label" value="2026-09-20 5:00 PM Draft"></label>
              <label class="pr-field-label">Official source URL<input class="bm-input" id="pr-imp-url" value="https://mapostcommission.gov/wp-content/uploads/2026/09/555-CMR-3.00-09-20-26-05-00-PM.pdf"></label>
              <label class="pr-field-label">Supersedes prior edition (optional)
                <select class="bm-select" id="pr-imp-supersedes">
                  <option value="">None</option>
                  ${editions.map((e) => `<option value="${prEsc(e.id)}">${prEsc(e.editionDate)} · ${prEsc(e.editionLabel || e.title)}</option>`).join('')}
                </select>
              </label>
              <label class="pr-field-label">Upload PDF file (optional if fetching official URL)<input class="bm-input" id="pr-imp-file" type="file" accept="application/pdf"></label>
            </div>
            <label class="pr-row-wrap"><input type="checkbox" id="pr-imp-latest" checked><span>Mark as latest applicable rule edition</span></label>
            <div class="pr-row-wrap">
              <button type="button" class="btn primary" id="pr-imp-submit">Import PDF &amp; Extract Provisions</button>
              <button type="button" class="btn" id="pr-imp-fetch">Fetch from Verified Official URL</button>
            </div>
          </section>`
        : ''
    }

    ${
      ed
        ? `<section class="panel pad pr-stack">
            <div class="row between" style="flex-wrap:wrap;gap:10px">
              <div>
                <h2>Verification Checklist · ${prEsc(ed.regulationCode)} (${prEsc(ed.editionDate)})</h2>
                <small class="muted">Official URL: ${prEsc(ed.officialUrl)} · Retrieved ${prFormatDate(ed.retrievedAt)} · SHA-256 <span class="pr-mono">${prEsc(ed.pdfSha256)}</span></small>
              </div>
              <div class="pr-row-wrap">
                <a class="btn" href="/api/baselines/${prEsc(ed.id)}/pdf" target="_blank" rel="noopener">Open Original PDF</a>
                <button type="button" class="btn" id="pr-toggle-pdf-preview">Toggle Inline PDF</button>
              </div>
            </div>
            <div id="pr-pdf-preview-wrap" hidden>
              <iframe class="pr-pdf-frame" title="Original baseline PDF" src="/api/baselines/${prEsc(ed.id)}/pdf"></iframe>
            </div>

            ${
              caps.review
                ? `<div class="pr-grid-equal">
                    <div class="panel pad pr-stack" style="background:var(--surface-subtle)">
                      <h3>Confirm Extracted Baseline</h3>
                      <p class="muted">Drafting is gated until extraction is confirmed.</p>
                      <label class="pr-field-label">Confirmation note<input class="bm-input" id="pr-confirm-note" placeholder="Verified against official POST PDF"></label>
                      <label class="pr-field-label">Rule status
                        <select class="bm-select" id="pr-confirm-status">
                          <option value="proposed" ${ed.ruleStatus === 'proposed' ? 'selected' : ''}>proposed</option>
                          <option value="effective" ${ed.ruleStatus === 'effective' ? 'selected' : ''}>effective</option>
                          <option value="superseded" ${ed.ruleStatus === 'superseded' ? 'selected' : ''}>superseded</option>
                        </select>
                      </label>
                      <label class="pr-row-wrap"><input type="checkbox" id="pr-confirm-latest" ${ed.isLatestApplicable ? 'checked' : ''}><span>Set as latest applicable edition</span></label>
                      <button type="button" class="btn primary" id="pr-confirm-btn">${ed.verificationStatus === 'confirmed' ? 'Re-confirm / Update Metadata' : 'Confirm Baseline Extraction'}</button>
                    </div>
                    <div class="panel pad pr-stack" style="background:var(--surface-subtle)">
                      <h3>Record Extraction Correction</h3>
                      <p class="muted">Preserves raw PDF text; overlays audited correction.</p>
                      <label class="pr-field-label">Provision anchor
                        <select class="bm-select" id="pr-corr-anchor">
                          ${provisions.map((p) => `<option value="${prEsc(p.anchorKey)}">${prEsc(p.anchorKey)} (p.${p.pageNum})</option>`).join('')}
                        </select>
                      </label>
                      <label class="pr-field-label">Field
                        <select class="bm-select" id="pr-corr-field">
                          <option value="text_content">text_content</option>
                          <option value="label">label</option>
                          <option value="section_num">section_num</option>
                          <option value="defined_term">defined_term</option>
                        </select>
                      </label>
                      <label class="pr-field-label">Corrected value<textarea class="bm-textarea" id="pr-corr-val" placeholder="Exact corrected text or label"></textarea></label>
                      <label class="pr-field-label">Correction rationale<input class="bm-input" id="pr-corr-rationale" placeholder="Why extraction needed adjustment"></label>
                      <button type="button" class="btn" id="pr-corr-submit">Record Correction</button>
                    </div>
                  </div>`
                : ''
            }

            ${
              otherEditions.length
                ? `<div class="pr-toolbar">
                    <label class="pr-field-label" style="min-width:260px">Compare against edition
                      <select class="bm-select" id="pr-diff-other">
                        ${otherEditions.map((o) => `<option value="${prEsc(o.id)}">${prEsc(o.editionDate)} · ${prEsc(o.editionLabel || o.title)}</option>`).join('')}
                      </select>
                    </label>
                    <button type="button" class="btn" id="pr-diff-run">Compare Editions &amp; Flag Impact</button>
                  </div>`
                : ''
            }
            ${
              prState.baselineDiff
                ? `<div class="pr-banner pr-impact-banner">
                    <strong>Edition Diff Summary</strong>
                    <div class="pr-row-wrap">
                      <span class="pr-badge">Unchanged: ${prState.baselineDiff.diff.summary.unchanged}</span>
                      <span class="pr-badge pr-badge-pending">Modified: ${prState.baselineDiff.diff.summary.modified}</span>
                      <span class="pr-badge pr-badge-confirmed">Added: ${prState.baselineDiff.diff.summary.added}</span>
                      <span class="pr-badge pr-badge-danger">Removed: ${prState.baselineDiff.diff.summary.removed}</span>
                      <span class="pr-badge pr-badge-pending">Renumbered: ${prState.baselineDiff.diff.summary.renumbered}</span>
                    </div>
                    ${
                      (prState.baselineDiff.impactedDrafts || []).length
                        ? `<small>Impacted active drafts: ${prState.baselineDiff.impactedDrafts.map((d) => prEsc(d.name)).join(', ')}</small>`
                        : ''
                    }
                  </div>`
                : ''
            }

            ${
              corrections.length
                ? `<details><summary>Audited Extraction Corrections (${corrections.length})</summary>
                    <div class="pr-stack" style="margin-top:8px">${corrections
                      .map(
                        (c) => `<div class="pr-comment"><b>${prEsc(c.anchorKey)} · ${prEsc(c.fieldName)}</b> — ${prEsc(c.rationale)}<small class="muted">By ${prEsc(c.actorLabel)} · ${prFormatDate(c.createdAt)}</small></div>`
                      )
                      .join('')}</div>
                  </details>`
                : ''
            }

            <details open>
              <summary>Extracted Provisions (${provisions.length})</summary>
              <div class="pr-provision-list" style="margin-top:10px">
                ${provisions
                  .map(
                    (p) => `<div class="pr-provision-card" style="padding-left:${16 + Math.min(p.depth || 0, 4) * 14}px">
                      <div class="row between" style="flex-wrap:wrap;gap:6px">
                        <div class="pr-row-wrap">
                          <b>${prEsc(p.anchorKey)}</b>
                          <span class="pr-badge">p.${p.pageNum}</span>
                          ${p.isDefinition ? `<span class="pr-badge pr-changed-badge">Def: ${prEsc(p.definedTerm || '')}</span>` : ''}
                          ${p.hasCorrections ? '<span class="pr-badge pr-badge-pending">Corrected</span>' : ''}
                          ${(p.extractionFlags || []).length ? `<span class="pr-badge pr-badge-pending">${prEsc(p.extractionFlags.join(', '))}</span>` : ''}
                        </div>
                        ${(p.crossRefs || []).length ? `<small class="muted">Refs: ${prEsc(p.crossRefs.join('; '))}</small>` : ''}
                      </div>
                      <div class="pr-provision-text">${prEsc(p.textContent)}</div>
                    </div>`
                  )
                  .join('')}
              </div>
            </details>
          </section>`
        : ''
    }
  </div>`;
}

function prRenderDraftsTab(ws) {
  const caps = prCapabilities(ws);
  const confirmedBaselines = (prState.baselines || []).filter((b) => b.verificationStatus === 'confirmed');
  const drafts = prState.drafts || [];
  const detail = prState.draftDetail;
  const draft = detail && detail.draft;
  const currentRev = detail && detail.currentRevision;
  const provisions = prState.liveProvisions || (detail && detail.liveProvisions) || [];
  const baseByAnchor = new Map(
    ((detail && detail.baselineProvisions) || []).map((b) => [b.anchorKey, b])
  );
  const revItems = prState.reviewItems || { threads: [], suggestions: [], changedPassagesSinceLastReview: [], reviewCursor: {} };
  const changedUids = new Set((revItems.changedPassagesSinceLastReview || []).map((c) => c.provisionUid));

  const selectedProv =
    provisions.find((p) => p.provisionUid === prState.selectedProvisionUid) || provisions[0] || null;

  return `<div class="pr-stack">
    <section class="panel pad pr-stack">
      <div class="row between" style="flex-wrap:wrap;gap:10px">
        <h2>Alternative Amendment Drafts (${drafts.length})</h2>
        ${
          confirmedBaselines.length && caps.drafting
            ? `<div class="pr-row-wrap">
                <select class="bm-select" id="pr-new-draft-base" style="width:auto">
                  ${confirmedBaselines.map((b) => `<option value="${prEsc(b.id)}">${prEsc(b.editionDate)} · ${prEsc(b.editionLabel || b.title)}</option>`).join('')}
                </select>
                <input class="bm-input" id="pr-new-draft-name" placeholder="New alternative name (e.g. Maritime Option A)" style="width:240px">
                <button type="button" class="btn primary" id="pr-new-draft-btn">Create Draft</button>
              </div>`
            : `<small class="muted">${confirmedBaselines.length ? 'Drafting capability required to create drafts.' : 'Confirm a baseline edition before creating amendment drafts.'}</small>`
        }
      </div>
      ${
        drafts.length
          ? `<div class="pr-toolbar">
              <div class="pr-toolbar-group">
                <label class="pr-field-label" style="min-width:250px">Active draft
                  <select class="bm-select" id="pr-draft-select">
                    ${drafts.map((d) => `<option value="${prEsc(d.id)}" ${draft && d.id === draft.id ? 'selected' : ''}>${prEsc(d.name)} (rev ${d.currentRevisionNumber})</option>`).join('')}
                  </select>
                </label>
                <button type="button" class="btn" id="pr-redline-toggle">${prState.redlineMode === 'redline' ? 'Showing: Word-Level Redline' : 'Showing: Clean Text'}</button>
              </div>
              ${
                draft && caps.drafting
                  ? `<div class="pr-toolbar-group">
                      <input class="bm-input" id="pr-fork-name" placeholder="Fork name" style="width:170px">
                      <button type="button" class="btn" id="pr-fork-btn">Fork Draft</button>
                      <button type="button" class="btn" id="pr-checkpoint-btn">Checkpoint Revision</button>
                    </div>`
                  : ''
              }
            </div>`
          : '<p class="muted">No amendment drafts created yet.</p>'
      }
    </section>

    ${
      draft
        ? `${
            draft.baselineImpact
              ? `<div class="pr-banner pr-impact-banner" role="status">
                  <strong>Newer baseline edition available (${prEsc(draft.baselineImpact.newerEditionDate)})</strong>
                  <div>Changed baseline anchors: ${prEsc((draft.baselineImpact.changedProvisionAnchors || []).join(', ') || 'none')}</div>
                  <small>Your edits on the prior baseline remain preserved until reviewed.</small>
                </div>`
              : ''
          }
          <div id="pr-presence-bar"></div>
          <div id="pr-conflict-banner" class="pr-banner pr-conflict-banner" role="alert" hidden></div>

          <div class="pr-grid-2">
            <div class="pr-stack">
              <div class="panel pad pr-stack">
                <div class="row between" style="flex-wrap:wrap;gap:8px">
                  <div>
                    <h3>${prEsc(draft.name)} · Revision ${draft.currentRevisionNumber}</h3>
                    <small class="muted">${prEsc(currentRev ? currentRev.summaryNote : '')} · ${prEsc(currentRev ? currentRev.actorLabel : '')}</small>
                  </div>
                  ${
                    caps.drafting
                      ? `<button type="button" class="btn" id="pr-open-insert-btn">+ Insert New Provision</button>`
                      : ''
                  }
                </div>
                <div id="pr-insert-form" class="panel pad pr-stack" hidden style="background:var(--surface-subtle)">
                  <h4>Insert New Provision</h4>
                  <div class="pr-grid-equal">
                    <label class="pr-field-label">Section number<input class="bm-input" id="pr-ins-sec" placeholder="3.08"></label>
                    <label class="pr-field-label">Label<input class="bm-input" id="pr-ins-label" placeholder="(c)"></label>
                  </div>
                  <label class="pr-field-label">Insert after
                    <select class="bm-select" id="pr-ins-after">
                      <option value="">(At beginning)</option>
                      ${provisions.map((p) => `<option value="${prEsc(p.provisionUid)}">${prEsc(p.baselineAnchorKey || (p.sectionNum + p.label) || p.provisionUid.slice(0, 8))}</option>`).join('')}
                    </select>
                  </label>
                  <label class="pr-field-label">Provision text<textarea class="bm-textarea" id="pr-ins-text" placeholder="Enter new regulatory text..."></textarea></label>
                  <label class="pr-field-label">Rationale<input class="bm-input" id="pr-ins-rationale" placeholder="Why this provision is inserted"></label>
                  <label class="pr-field-label">Authority refs (comma-separated)<input class="bm-input" id="pr-ins-refs" placeholder="M.G.L. c. 6E, § 1"></label>
                  <div class="pr-row-wrap">
                    <button type="button" class="btn primary" id="pr-ins-submit">Commit Insert</button>
                    <button type="button" class="btn" id="pr-ins-cancel">Cancel</button>
                  </div>
                </div>
              </div>

              <div class="pr-provision-list">
                ${provisions
                  .map((p, idx) => {
                    const base = p.baselineAnchorKey ? baseByAnchor.get(p.baselineAnchorKey) : null;
                    const oldText = p.status === 'inserted' ? '' : (base ? base.textContent : p.text);
                    const newText = p.status === 'deleted' ? '' : p.text;
                    const isSelected = selectedProv && selectedProv.provisionUid === p.provisionUid;
                    const isLiveEditing = prState.liveEditProvisionUid === p.provisionUid;
                    const changedSinceReview = changedUids.has(p.provisionUid);
                    const statusBadgeClass =
                      p.status === 'inserted'
                        ? 'pr-badge-confirmed'
                        : p.status === 'deleted'
                          ? 'pr-badge-danger'
                          : p.status === 'modified' || p.status === 'reordered'
                            ? 'pr-badge-pending'
                            : '';

                    return `<div class="pr-provision-card pr-provision-${prEsc(p.status)} ${isSelected ? 'pr-provision-active' : ''}" data-prov-uid="${prEsc(p.provisionUid)}" style="padding-left:${16 + Math.min(p.depth || 0, 4) * 14}px">
                      <div class="row between" style="flex-wrap:wrap;gap:6px">
                        <div class="pr-row-wrap">
                          <b>${prEsc(p.baselineAnchorKey || [p.sectionNum, p.label].filter(Boolean).join('') || 'Inserted')}</b>
                          <span class="pr-badge ${statusBadgeClass}">${prEsc(p.status)}</span>
                          ${p.flags && p.flags.reordered ? '<span class="pr-badge pr-badge-pending">reordered</span>' : ''}
                          ${p.flags && p.flags.renumbered ? '<span class="pr-badge pr-badge-pending">renumbered</span>' : ''}
                          ${p.flags && p.flags.referenceChanged ? '<span class="pr-badge pr-badge-danger">referenceChanged</span>' : ''}
                          ${changedSinceReview ? '<span class="pr-badge pr-changed-badge">Changed since last review</span>' : ''}
                          ${(p.conflictFlags || []).map((f) => `<span class="pr-badge pr-badge-danger">${prEsc(f)}</span>`).join('')}
                        </div>
                        <div class="pr-row-wrap">
                          <button type="button" class="btn acct-btn pr-focus-prov" data-uid="${prEsc(p.provisionUid)}">Review Panel</button>
                          ${
                            caps.drafting && p.status !== 'deleted'
                              ? `<button type="button" class="btn acct-btn pr-live-edit-toggle" data-uid="${prEsc(p.provisionUid)}">${isLiveEditing ? 'Close Live Editor' : 'Live Co-Edit'}</button>
                                 <button type="button" class="btn acct-btn pr-rev-edit-toggle" data-uid="${prEsc(p.provisionUid)}">Revise + Rationale</button>`
                              : ''
                          }
                          ${
                            caps.drafting && p.status !== 'deleted' && idx > 0
                              ? `<button type="button" class="btn acct-btn pr-move-up" data-uid="${prEsc(p.provisionUid)}" title="Move up">↑</button>`
                              : ''
                          }
                          ${
                            caps.drafting && p.status !== 'deleted'
                              ? `<button type="button" class="btn acct-btn pr-delete-prov" data-uid="${prEsc(p.provisionUid)}">Delete</button>`
                              : ''
                          }
                        </div>
                      </div>

                      <div class="pr-provision-text" data-pr-text-uid="${prEsc(p.provisionUid)}">${
                        prState.redlineMode === 'redline'
                          ? prRenderAccessibleRedline(oldText, newText)
                          : prEsc(p.status === 'deleted' ? '[Deleted in draft] ' + p.text : p.text)
                      }</div>

                      ${
                        p.rationale || (p.authorityRefs && p.authorityRefs.length)
                          ? `<small class="muted">${p.rationale ? 'Rationale: ' + prEsc(p.rationale) : ''}${p.authorityRefs && p.authorityRefs.length ? ' · Authority: ' + prEsc(p.authorityRefs.map((r) => r.citation).join(', ')) : ''}</small>`
                          : ''
                      }

                      ${
                        isLiveEditing && caps.drafting
                          ? `<div class="pr-stack" style="padding-top:6px;border-top:1px solid var(--border)">
                              <label class="pr-field-label">Live Collaborative CRDT Editor (broadcasts keystrokes &amp; syncs via WebSocket)
                                <textarea class="bm-textarea" id="pr-live-textarea" data-uid="${prEsc(p.provisionUid)}">${prEsc(p.text)}</textarea>
                              </label>
                            </div>`
                          : ''
                      }

                      <div class="pr-rev-form pr-stack" id="pr-rev-form-${prEsc(p.provisionUid)}" hidden style="padding-top:8px;border-top:1px solid var(--border)">
                        <label class="pr-field-label">Replacement text<textarea class="bm-textarea pr-rev-text">${prEsc(p.text)}</textarea></label>
                        <div class="pr-grid-equal">
                          <label class="pr-field-label">Label<input class="bm-input pr-rev-label" value="${prEsc(p.label || '')}"></label>
                          <label class="pr-field-label">Authority refs (comma-separated)<input class="bm-input pr-rev-refs" value="${prEsc((p.authorityRefs || []).map((r) => r.citation).join(', '))}"></label>
                        </div>
                        <label class="pr-field-label">Amendment rationale<input class="bm-input pr-rev-rationale" value="${prEsc(p.rationale || '')}" placeholder="Legal/operational rationale"></label>
                        <div class="pr-row-wrap">
                          <button type="button" class="btn primary pr-rev-commit" data-uid="${prEsc(p.provisionUid)}">Save Revision</button>
                        </div>
                      </div>
                    </div>`;
                  })
                  .join('')}
              </div>

              <details class="panel pad">
                <summary>Revision History &amp; Non-Destructive Restore (${prState.revisions.length})</summary>
                <div class="pr-stack" style="margin-top:10px">
                  ${prState.revisions
                    .map(
                      (r) => `<div class="line between" style="padding:8px 0;flex-wrap:wrap;gap:8px">
                        <div>
                          <b>Rev ${r.revisionNumber}</b> · ${prEsc(r.operation)} · ${prEsc(r.actorLabel)}
                          <small class="muted">${prEsc(r.summaryNote || 'No note')} · ${prFormatDate(r.createdAt)}</small>
                        </div>
                        ${
                          caps.drafting && r.id !== draft.currentRevisionId
                            ? `<button type="button" class="btn acct-btn pr-restore-rev" data-rev-id="${prEsc(r.id)}">Restore as Next Revision</button>`
                            : '<span class="pr-badge">Current</span>'
                        }
                      </div>`
                    )
                    .join('')}
                </div>
              </details>
            </div>

            <aside class="pr-drawer" aria-label="Anchored threads and suggestions">
              <div class="row between">
                <h2>Review Drawer</h2>
                <span class="pr-badge">${(revItems.counts && revItems.counts.openThreads) || 0} open · ${(revItems.counts && revItems.counts.pendingSuggestions) || 0} pending</span>
              </div>
              <div class="pr-banner">
                <div class="row between">
                  <span>Last reviewed: <b>Rev ${(revItems.reviewCursor && revItems.reviewCursor.lastReviewedRevisionNumber) || 0}</b> / ${draft.currentRevisionNumber}</span>
                  <button type="button" class="btn acct-btn" id="pr-mark-reviewed-btn">Mark Rev ${draft.currentRevisionNumber} Reviewed</button>
                </div>
                <small class="muted">${(revItems.changedPassagesSinceLastReview || []).length} passage(s) changed since your last review.</small>
              </div>

              ${
                selectedProv && (caps.review || caps.drafting)
                  ? `<details open>
                      <summary>Add Thread or Suggestion on ${prEsc(selectedProv.baselineAnchorKey || selectedProv.sectionNum || 'Selected Provision')}</summary>
                      <div class="pr-stack" style="margin-top:8px">
                        <label class="pr-field-label">Target substring (leave blank for full provision)
                          <input class="bm-input" id="pr-anchor-quote" placeholder="Exact phrase to anchor">
                        </label>
                        <label class="pr-field-label">Comment / Thread body
                          <textarea class="bm-textarea" id="pr-thread-body" placeholder="Raise a legal or operational review point..." style="min-height:60px"></textarea>
                        </label>
                        <button type="button" class="btn" id="pr-create-thread-btn">Start Anchored Thread</button>
                        <hr style="margin:4px 0">
                        <label class="pr-field-label">Suggested replacement text
                          <textarea class="bm-textarea" id="pr-sug-text" placeholder="Proposed wording for target substring..." style="min-height:60px"></textarea>
                        </label>
                        <label class="pr-field-label">Suggestion rationale
                          <input class="bm-input" id="pr-sug-rationale" placeholder="Why this wording is clearer">
                        </label>
                        <button type="button" class="btn primary" id="pr-create-sug-btn">Propose Wording Suggestion</button>
                      </div>
                    </details>`
                  : ''
              }

              <div class="pr-stack">
                <h3>Threads (${(revItems.threads || []).length})</h3>
                ${(revItems.threads || []).length
                  ? revItems.threads
                      .map(
                        (t) => `<div class="pr-thread-card">
                          <div class="row between" style="flex-wrap:wrap;gap:6px">
                            <div class="pr-row-wrap">
                              <span class="pr-badge pr-anchor-${prEsc(t.anchorStatus)}">${prEsc(t.anchorStatus)}</span>
                              <span class="pr-badge ${t.threadStatus === 'resolved' ? 'pr-badge-confirmed' : 'pr-badge-pending'}">${prEsc(t.threadStatus)}</span>
                            </div>
                            <small class="muted">${prEsc(t.createdByLabel)}</small>
                          </div>
                          <div class="pr-quote-box">${prEsc(t.quoteText)}</div>
                          <div class="pr-stack" style="gap:6px">
                            ${(t.comments || []).map((c) => `<div class="pr-comment"><b>${prEsc(c.authorLabel)}</b>: ${prEsc(c.body)}</div>`).join('')}
                          </div>
                          ${
                            caps.review || caps.drafting
                              ? `<div class="pr-row-wrap">
                                  <input class="bm-input pr-reply-input" data-thread-id="${prEsc(t.id)}" placeholder="Reply..." style="flex:1">
                                  <button type="button" class="btn acct-btn pr-reply-btn" data-thread-id="${prEsc(t.id)}">Reply</button>
                                  ${
                                    t.threadStatus === 'open'
                                      ? `<button type="button" class="btn acct-btn pr-resolve-btn" data-thread-id="${prEsc(t.id)}">Resolve</button>`
                                      : `<button type="button" class="btn acct-btn pr-reopen-btn" data-thread-id="${prEsc(t.id)}">Reopen</button>`
                                  }
                                </div>`
                              : ''
                          }
                        </div>`
                      )
                      .join('')
                  : '<small class="muted">No anchored threads yet.</small>'}
              </div>

              <div class="pr-stack">
                <h3>Wording Suggestions (${(revItems.suggestions || []).length})</h3>
                ${(revItems.suggestions || []).length
                  ? revItems.suggestions
                      .map(
                        (s) => `<div class="pr-suggestion-card">
                          <div class="row between" style="flex-wrap:wrap;gap:6px">
                            <div class="pr-row-wrap">
                              <span class="pr-badge pr-anchor-${prEsc(s.anchorStatus)}">${prEsc(s.anchorStatus)}</span>
                              <span class="pr-badge ${s.decisionStatus === 'accepted' ? 'pr-badge-confirmed' : s.decisionStatus === 'pending' ? 'pr-badge-pending' : 'pr-badge-danger'}">${prEsc(s.decisionStatus)}</span>
                            </div>
                            <small class="muted">${prEsc(s.createdByLabel)}</small>
                          </div>
                          <div class="pr-quote-box">${prRenderAccessibleRedline(s.originalText, s.suggestedText)}</div>
                          ${s.rationale ? `<small class="muted">Rationale: ${prEsc(s.rationale)}</small>` : ''}
                          ${
                            s.decisionStatus === 'pending' && caps.drafting
                              ? `<div class="pr-stack" style="gap:6px">
                                  <input class="bm-input pr-sug-dec-rat" data-sug-id="${prEsc(s.id)}" placeholder="Decision rationale (required)">
                                  <div class="pr-row-wrap">
                                    <button type="button" class="btn primary acct-btn pr-sug-accept" data-sug-id="${prEsc(s.id)}">Accept</button>
                                    <button type="button" class="btn acct-btn pr-sug-reject" data-sug-id="${prEsc(s.id)}">Reject</button>
                                  </div>
                                </div>`
                              : s.decisionRationale
                                ? `<small class="muted">Decision (${prEsc(s.decidedByLabel || '')}): ${prEsc(s.decisionRationale)}</small>`
                                : ''
                          }
                        </div>`
                      )
                      .join('')
                  : '<small class="muted">No suggestions yet.</small>'}
              </div>
            </aside>
          </div>`
        : ''
    }
  </div>`;
}

function prRenderCompareTab() {
  const baselines = prState.baselines || [];
  const drafts = prState.drafts || [];
  const cmp = prState.compareResult;
  return `<div class="pr-stack">
    <section class="panel pad pr-stack">
      <h2>Compare Baseline vs Alternative Drafts</h2>
      <div class="pr-grid-equal">
        <label class="pr-field-label">Left side
          <select class="bm-select" id="pr-cmp-left">
            ${baselines.map((b) => `<option value="base:${prEsc(b.id)}" ${prState.compareLeft === 'base:' + b.id ? 'selected' : ''}>Baseline · ${prEsc(b.editionDate)} (${prEsc(b.editionLabel || b.title)})</option>`).join('')}
            ${drafts.map((d) => `<option value="draft:${prEsc(d.id)}" ${prState.compareLeft === 'draft:' + d.id ? 'selected' : ''}>Draft · ${prEsc(d.name)} (rev ${d.currentRevisionNumber})</option>`).join('')}
          </select>
        </label>
        <label class="pr-field-label">Right side (Draft)
          <select class="bm-select" id="pr-cmp-right">
            ${drafts.map((d) => `<option value="${prEsc(d.id)}" ${prState.compareRightDraftId === d.id ? 'selected' : ''}>${prEsc(d.name)} (rev ${d.currentRevisionNumber})</option>`).join('')}
          </select>
        </label>
      </div>
      <div class="pr-row-wrap">
        <button type="button" class="btn primary" id="pr-cmp-run" ${drafts.length ? '' : 'disabled'}>Compare Side-by-Side</button>
        <button type="button" class="btn" id="pr-cmp-mode">${prState.redlineMode === 'redline' ? 'Mode: Accessible Redline' : 'Mode: Clean Text'}</button>
      </div>
    </section>

    ${
      cmp
        ? `<section class="panel pad pr-stack">
            <div class="pr-row-wrap">
              <span class="pr-badge">Unchanged: ${cmp.summary.unchanged}</span>
              <span class="pr-badge pr-badge-pending">Modified: ${cmp.summary.modified}</span>
              <span class="pr-badge pr-badge-confirmed">Inserted: ${cmp.summary.inserted}</span>
              <span class="pr-badge pr-badge-danger">Deleted: ${cmp.summary.deleted}</span>
              <span class="pr-badge pr-badge-pending">Reordered: ${cmp.summary.reordered}</span>
            </div>
            <div class="pr-provision-list">
              ${(cmp.provisions || [])
                .filter((p) => p.changeType !== 'unchanged')
                .map(
                  (p) => `<div class="pr-provision-card pr-provision-${prEsc(p.changeType)}">
                    <div class="pr-row-wrap">
                      <b>${prEsc(p.baselineAnchorKey || [p.sectionNum, p.label].filter(Boolean).join('') || 'Provision')}</b>
                      <span class="pr-badge">${prEsc(p.changeType)}</span>
                      ${p.flags && p.flags.referenceChanged ? '<span class="pr-badge pr-badge-danger">referenceChanged</span>' : ''}
                    </div>
                    ${
                      prState.redlineMode === 'redline'
                        ? `<div class="pr-provision-text">${prRenderAccessibleRedline(p.cleanLeftText, p.cleanRightText)}</div>`
                        : `<div class="pr-grid-equal">
                            <div><small class="muted">Left</small><div class="pr-provision-text">${prEsc(p.cleanLeftText || '—')}</div></div>
                            <div><small class="muted">Right</small><div class="pr-provision-text">${prEsc(p.cleanRightText || '—')}</div></div>
                          </div>`
                    }
                    ${p.rationale ? `<small class="muted">Rationale: ${prEsc(p.rationale)}</small>` : ''}
                  </div>`
                )
                .join('') || '<p class="muted">No differences found between selected sides.</p>'}
            </div>
          </section>`
        : ''
    }
  </div>`;
}

function prRenderRuleLabTab(ws) {
  const caps = prCapabilities(ws);
  const confirmedBaselines = (prState.baselines || []).filter((b) => b.verificationStatus === 'confirmed');
  const matchingDrafts = (prState.drafts || []).filter((d) => d.baselineEditionId === prState.selectedBaselineId);
  const cmp = prState.ruleLabCompare;
  const counts = (cmp && cmp.counts) || { changed: 0, unchanged: 0, unresolved: 0, untestedOrStale: 0 };

  return `<div class="pr-stack">
    <div class="pr-banner pr-manual-banner" role="note">
      <strong>Manual Reviewer Judgment — Human assessment per revision; not an automated legal determination.</strong>
      <span>Assessments record reviewer judgment for specific cited wording digests and automatically flag stale when cited provisions change.</span>
    </div>

    <section class="panel pad pr-stack">
      <div class="row between" style="flex-wrap:wrap;gap:10px">
        <h2>POST 555 CMR 3.00 Scenarios &amp; Alternatives</h2>
        <div class="pr-row-wrap">
          <label class="pr-field-label" style="min-width:220px">Baseline
            <select class="bm-select" id="pr-rl-base">
              ${(prState.baselines || []).map((b) => `<option value="${prEsc(b.id)}" ${b.id === prState.selectedBaselineId ? 'selected' : ''}>${prEsc(b.editionDate)} · ${prEsc(b.verificationStatus)}</option>`).join('')}
            </select>
          </label>
          ${
            (caps.review || caps.drafting) && confirmedBaselines.some((b) => b.id === prState.selectedBaselineId)
              ? `<button type="button" class="btn primary" id="pr-rl-seed">Seed Default Scenarios</button>`
              : ''
          }
        </div>
      </div>

      ${
        matchingDrafts.length
          ? `<div class="pr-row-wrap">
              <span class="muted">Compare alternatives:</span>
              ${matchingDrafts
                .map(
                  (d) => `<label class="pr-row-wrap"><input type="checkbox" class="pr-rl-draft-cb" value="${prEsc(d.id)}" ${prState.ruleLabDraftIds.includes(d.id) ? 'checked' : ''}><span>${prEsc(d.name)} (rev ${d.currentRevisionNumber})</span></label>`
                )
                .join('')}
              <button type="button" class="btn" id="pr-rl-refresh-cmp">Update Matrix</button>
            </div>`
          : '<small class="muted">No drafts for this baseline yet; showing baseline assessments.</small>'
      }

      <div class="pr-bucket-grid">
        <div class="pr-bucket-card pr-bucket-changed"><small class="muted">Changed</small><b>${counts.changed}</b></div>
        <div class="pr-bucket-card pr-bucket-unchanged"><small class="muted">Unchanged</small><b>${counts.unchanged}</b></div>
        <div class="pr-bucket-card pr-bucket-unresolved"><small class="muted">Unresolved</small><b>${counts.unresolved}</b></div>
        <div class="pr-bucket-card pr-bucket-stale"><small class="muted">Untested / Stale</small><b>${counts.untestedOrStale}</b></div>
      </div>
    </section>

    ${
      cmp && (cmp.matrix || []).length
        ? `<div class="pr-table-scroll">
            <table class="pr-matrix-table">
              <thead>
                <tr>
                  <th>Synthetic Scenario</th>
                  <th>Baseline Assessment</th>
                  ${(cmp.alternatives || []).map((alt) => `<th>${prEsc(alt.draftName)} (Rev ${alt.revisionNumber})</th>`).join('')}
                </tr>
              </thead>
              <tbody>
                ${cmp.matrix
                  .map((row) => {
                    const sc = row.scenario;
                    const renderEvalCell = (ev, targetType, draftMeta) => {
                      const st = ev.isStale || ev.state === 'stale' ? 'stale' : ev.state;
                      const badgeCls =
                        st === 'assessed'
                          ? 'pr-badge-confirmed'
                          : st === 'unresolved'
                            ? 'pr-badge-pending'
                            : 'pr-badge-danger';
                      const assess = ev.assessment;
                      return `<div class="pr-stack" style="gap:6px">
                        <div class="pr-row-wrap">
                          <span class="pr-badge ${badgeCls}">${prEsc(st)}</span>
                          ${ev.carriedFromPriorRevision ? `<span class="pr-badge">carried from R${ev.assessedRevisionNumber}</span>` : ''}
                        </div>
                        ${assess && assess.outcomeLabel ? `<b>${prEsc(assess.outcomeLabel)}</b>` : ''}
                        ${ev.staleReason ? `<small style="color:var(--danger-ink)">${prEsc(ev.staleReason)}</small>` : ''}
                        ${assess && assess.reviewerNotes ? `<small class="muted">${prEsc(assess.reviewerNotes)}</small>` : ''}
                        ${
                          caps.review
                            ? `<details>
                                <summary>Record Manual Assessment</summary>
                                <div class="pr-stack" style="margin-top:6px">
                                  <select class="bm-select pr-rl-state">
                                    <option value="assessed" ${st === 'assessed' ? 'selected' : ''}>assessed</option>
                                    <option value="unresolved" ${st === 'unresolved' ? 'selected' : ''}>unresolved</option>
                                    <option value="unassessed" ${st === 'unassessed' ? 'selected' : ''}>unassessed</option>
                                  </select>
                                  <input class="bm-input pr-rl-outcome" placeholder="Outcome label" value="${prEsc((assess && assess.outcomeLabel) || sc.expectedOutcome || '')}">
                                  <input class="bm-input pr-rl-notes" placeholder="Reviewer notes" value="${prEsc((assess && assess.reviewerNotes) || '')}">
                                  <button type="button" class="btn acct-btn primary pr-rl-save-assess"
                                    data-scenario-id="${prEsc(sc.id)}"
                                    data-target-type="${prEsc(targetType)}"
                                    data-draft-id="${prEsc(draftMeta ? draftMeta.draftId : '')}"
                                    data-revision-id="${prEsc(draftMeta ? draftMeta.revisionId : '')}">Save Assessment</button>
                                </div>
                              </details>`
                            : ''
                        }
                      </div>`;
                    };

                    return `<tr>
                      <td>
                        <b>${prEsc(sc.title)}</b>
                        <div class="pr-row-wrap" style="margin:4px 0"><span class="pr-badge">${prEsc(sc.category)}</span>${sc.isSynthetic ? '<span class="pr-badge">Synthetic</span>' : ''}</div>
                        <small class="muted">Cited: ${prEsc((sc.citedProvisions || []).map((c) => c.anchorKey).join(', '))}</small>
                      </td>
                      <td>${renderEvalCell(row.baseline, 'baseline', null)}</td>
                      ${(cmp.alternatives || [])
                        .map((alt) => `<td>${renderEvalCell(row.alternatives[alt.draftId], 'draft_revision', alt)}</td>`)
                        .join('')}
                    </tr>`;
                  })
                  .join('')}
              </tbody>
            </table>
          </div>`
        : '<section class="panel pad"><p class="muted">No scenarios yet. Seed the 3 default synthetic POST scenarios or create one below.</p></section>'
    }

    ${
      caps.review || caps.drafting
        ? `<section class="panel pad pr-stack">
            <h3>Create Custom Synthetic Scenario</h3>
            <div class="pr-grid-equal">
              <label class="pr-field-label">Title<input class="bm-input" id="pr-rl-new-title" placeholder="e.g. Seasonal Lifeguard Crossing Patrol"></label>
              <label class="pr-field-label">Category
                <select class="bm-select" id="pr-rl-new-cat">
                  <option value="custom">custom</option>
                  <option value="maritime_duties">maritime_duties</option>
                  <option value="appointment_type">appointment_type</option>
                  <option value="dual_role">dual_role</option>
                </select>
              </label>
              <label class="pr-field-label">Cited anchor keys (comma-separated)<input class="bm-input" id="pr-rl-new-cited" placeholder="3.04(1)(a), 3.04(2)"></label>
              <label class="pr-field-label">Expected outcome<input class="bm-input" id="pr-rl-new-outcome" placeholder="Not Covered — Non-Sworn"></label>
            </div>
            <label class="pr-field-label">Synthetic facts summary<textarea class="bm-textarea" id="pr-rl-new-facts" placeholder="Describe actor, role, appointment, and conduct..." style="min-height:60px"></textarea></label>
            <button type="button" class="btn primary" id="pr-rl-create-btn">Add Synthetic Scenario</button>
          </section>`
        : ''
    }
  </div>`;
}

function prRenderApprovalTab(ws) {
  const caps = prCapabilities(ws);
  const st = prState.approvalStatus;
  const drafts = prState.drafts || [];
  const exportsList = prState.exportsList || [];
  if (!drafts.length) {
    return '<section class="panel pad"><p class="muted">Create an amendment draft first to review approval readiness and export packages.</p></section>';
  }
  if (!st) {
    return '<section class="panel pad"><p class="muted">Loading approval readiness…</p></section>';
  }

  const counts = st.counts || {};
  const blocking = st.blockingItems || [];
  const unassessed = st.unassessedScenarios || [];
  const unresolved = st.unresolvedScenarios || [];

  return `<div class="pr-stack">
    <section class="panel pad pr-stack">
      <div class="row between" style="flex-wrap:wrap;gap:10px">
        <div>
          <h2>Approval Gate &amp; Fixed-Revision Handoff</h2>
          <small class="muted">Revision ${st.currentRevisionNumber} · Digest <span class="pr-mono">${prEsc(st.currentRevisionDigest)}</span></small>
        </div>
        <div class="pr-row-wrap">
          <select class="bm-select" id="pr-ap-draft-select" style="width:auto">
            ${drafts.map((d) => `<option value="${prEsc(d.id)}" ${d.id === prState.selectedDraftId ? 'selected' : ''}>${prEsc(d.name)} (rev ${d.currentRevisionNumber})</option>`).join('')}
          </select>
          <span class="pr-badge ${st.isApproved ? 'pr-badge-confirmed' : st.readyForApproval ? 'pr-badge-effective' : 'pr-badge-pending'}">
            ${st.isApproved ? 'Approved Fixed Revision' : st.readyForApproval ? 'Ready for Approval' : `${counts.blockingTotal || 0} Blocking Item(s)`}
          </span>
        </div>
      </div>

      ${
        st.approval
          ? `<div class="pr-banner pr-manual-banner">
              <strong>Approved by ${prEsc(st.approval.approvedByLabel)} at ${prFormatDate(st.approval.approvedAt)}</strong>
              <div>Note: ${prEsc(st.approval.approvalNote)}</div>
              <small>Status: ${prEsc(st.approval.status)} · Bound to revision ${prEsc(st.approval.revisionId)}</small>
            </div>`
          : st.latestApproval && st.latestApproval.status === 'superseded'
            ? `<div class="pr-banner pr-impact-banner">
                <strong>Prior approval superseded by newer edits</strong>
                <small>Earlier approval by ${prEsc(st.latestApproval.approvedByLabel)} is marked superseded. Approve the current revision before counsel handoff.</small>
              </div>`
            : ''
      }

      <div class="pr-bucket-grid">
        <div class="pr-bucket-card"><small class="muted">Open threads</small><b>${counts.openThreads || 0}</b></div>
        <div class="pr-bucket-card"><small class="muted">Pending suggestions</small><b>${counts.pendingSuggestions || 0}</b></div>
        <div class="pr-bucket-card"><small class="muted">Detached anchors</small><b>${counts.detachedAnchors || 0}</b></div>
        <div class="pr-bucket-card"><small class="muted">Stale Rule Lab</small><b>${counts.staleAssessments || 0}</b></div>
      </div>

      ${
        blocking.length
          ? `<div class="pr-stack">
              <h3>Blocking Items (require resolution or explicit exception rationale)</h3>
              ${blocking
                .map(
                  (item) => `<div class="pr-thread-card">
                    <div class="pr-row-wrap"><span class="pr-badge pr-badge-danger">${prEsc(item.itemType)}</span><b>${prEsc(item.title)}</b></div>
                    <small class="muted">${prEsc(item.detail)}</small>
                    <input class="bm-input pr-exc-input" data-item-type="${prEsc(item.itemType)}" data-item-id="${prEsc(item.itemId)}" placeholder="Optional exception rationale to waive this blocker...">
                  </div>`
                )
                .join('')}
            </div>`
          : ''
      }

      ${
        unassessed.length || unresolved.length
          ? `<div class="pr-banner pr-impact-banner">
              <strong>Rule Lab Advisory (${unassessed.length} unassessed · ${unresolved.length} unresolved)</strong>
              <small>${prEsc(st.ruleLabNotice || '')}</small>
            </div>`
          : ''
      }

      ${
        caps.approval && !st.isApproved
          ? `<div class="panel pad pr-stack" style="background:var(--surface-subtle)">
              <h3>Approve Current Fixed Revision</h3>
              ${!st.canApprove ? '<p class="muted" role="alert">Workspace policy disallows self-approval for the author of this revision.</p>' : ''}
              <label class="pr-field-label">Approval note<input class="bm-input" id="pr-ap-note" placeholder="Approved for Select Board / Town Counsel review"></label>
              <button type="button" class="btn primary" id="pr-ap-submit" ${st.canApprove ? '' : 'disabled'}>Approve Fixed Revision</button>
            </div>`
          : ''
      }
    </section>

    <section class="panel pad pr-stack">
      <h2>DOCX Review Package Export</h2>
      <p class="muted">Generates standards-compliant OOXML tracked-changes <code>redline.docx</code>, <code>clean.docx</code>, <code>change-memo.docx</code>, and <code>manifest.json</code>. Internal comments and PII are excluded by default.</p>
      <div class="pr-row-wrap">
        <label class="row" style="gap:6px"><input type="checkbox" id="pr-exp-req-ap"><span>Require active approval</span></label>
        <label class="row" style="gap:6px"><input type="checkbox" id="pr-exp-internal"><span>Include internal comments (off by default)</span></label>
        <button type="button" class="btn primary" id="pr-exp-btn">Generate DOCX Package</button>
      </div>

      <div class="pr-stack">
        <h3>Generated Export Packages (${exportsList.length})</h3>
        ${
          exportsList.length
            ? exportsList
                .map(
                  (pkg) => `<div class="pr-thread-card">
                    <div class="row between" style="flex-wrap:wrap;gap:8px">
                      <div>
                        <b>Package · Rev ${pkg.revisionNumber}</b>
                        ${pkg.approvalId ? '<span class="pr-badge pr-badge-confirmed">Approved Handoff</span>' : '<span class="pr-badge pr-badge-pending">Unapproved Draft Export</span>'}
                        ${pkg.includeInternalComments ? '<span class="pr-badge pr-badge-pending">Includes Internal Comments</span>' : '<span class="pr-badge">Public/Counsel Safe</span>'}
                      </div>
                      <small class="muted">${prFormatDate(pkg.createdAt)}</small>
                    </div>
                    <div class="pr-row-wrap">
                      ${(pkg.artifacts || [])
                        .map(
                          (a) => `<a class="btn acct-btn" href="${prEsc(a.downloadUrl)}" download="${prEsc(a.name)}">Download ${prEsc(a.name)}</a>`
                        )
                        .join('')}
                    </div>
                  </div>`
                )
                .join('')
            : '<small class="muted">No export packages generated for this draft yet.</small>'
        }
      </div>
    </section>
  </div>`;
}

function prWireEvents(ws) {
  const wsSel = document.getElementById('pr-ws-select');
  if (wsSel) {
    wsSel.onchange = async () => {
      const nextWsId = wsSel.value;
      resetPostReviewState({ keepSubtab: true, workspaceId: nextWsId });
      authState.activeWorkspaceId = nextWsId;
      if (typeof renderAccountHeader === 'function') renderAccountHeader();
      if (typeof schedulePreferencesSave === 'function') schedulePreferencesSave({ activeWorkspaceId: nextWsId });
      await prLoadAndRender();
    };
  }

  document.querySelectorAll('[data-pr-tab]').forEach((btn) => {
    btn.onclick = async () => {
      const nextTab = btn.dataset.prTab;
      if (nextTab !== 'drafts' && typeof disconnectCollab === 'function') disconnectCollab();
      prState.subtab = nextTab;
      prSetFeedback(null, '');
      await prLoadAndRender();
    };
  });

  // Baselines events
  document.querySelectorAll('.pr-select-baseline').forEach((btn) => {
    btn.onclick = async () => {
      prState.selectedBaselineId = btn.dataset.editionId;
      prState.baselineDiff = null;
      await prLoadAndRender();
    };
  });

  const togglePdfBtn = document.getElementById('pr-toggle-pdf-preview');
  if (togglePdfBtn) {
    togglePdfBtn.onclick = () => {
      const wrap = document.getElementById('pr-pdf-preview-wrap');
      if (wrap) wrap.hidden = !wrap.hidden;
    };
  }

  const importBaseline = async (fetchOfficialUrl) => {
    const code = document.getElementById('pr-imp-code')?.value.trim() || '555 CMR 3.00';
    const title = document.getElementById('pr-imp-title')?.value.trim() || '';
    const ruleStatus = document.getElementById('pr-imp-status')?.value || 'proposed';
    const editionDate = document.getElementById('pr-imp-date')?.value || '';
    const editionLabel = document.getElementById('pr-imp-label')?.value.trim() || '';
    const officialUrl = document.getElementById('pr-imp-url')?.value.trim() || '';
    const supersedesEditionId = document.getElementById('pr-imp-supersedes')?.value || null;
    const isLatestApplicable = Boolean(document.getElementById('pr-imp-latest')?.checked);
    const fileInput = document.getElementById('pr-imp-file');

    let pdfBase64 = null;
    if (!fetchOfficialUrl) {
      const file = fileInput && fileInput.files && fileInput.files[0];
      if (!file) {
        prSetFeedback('error', 'Choose a PDF file to upload, or click Fetch from Verified Official URL.');
        prRenderOnly();
        return;
      }
      const buf = new Uint8Array(await file.arrayBuffer());
      let bin = '';
      for (let i = 0; i < buf.length; i += 8192) {
        bin += String.fromCharCode(...buf.subarray(i, i + 8192));
      }
      pdfBase64 = btoa(bin);
    }

    try {
      const res = await apiRequest('/api/baselines/import', {
        method: 'POST',
        body: {
          workspaceId: ws.id,
          regulationCode: code,
          title,
          ruleStatus,
          isLatestApplicable,
          officialUrl,
          editionDate,
          editionLabel,
          supersedesEditionId: supersedesEditionId || null,
          ...(pdfBase64 ? { pdfBase64 } : { fetchOfficialUrl: true }),
        },
      });
      prState.selectedBaselineId = res.edition.id;
      prSetFeedback('status', `Imported ${res.provisions.length} provision(s) from ${res.edition.editionDate}.`);
      await prLoadAndRender();
    } catch (err) {
      prSetFeedback('error', err.message || 'Baseline import failed');
      prRenderOnly();
    }
  };

  const impSubmitBtn = document.getElementById('pr-imp-submit');
  if (impSubmitBtn) impSubmitBtn.onclick = () => importBaseline(false);
  const impFetchBtn = document.getElementById('pr-imp-fetch');
  if (impFetchBtn) impFetchBtn.onclick = () => importBaseline(true);

  const confirmBtn = document.getElementById('pr-confirm-btn');
  if (confirmBtn && prState.selectedBaselineId) {
    confirmBtn.onclick = async () => {
      try {
        await apiRequest('/api/baselines/' + encodeURIComponent(prState.selectedBaselineId) + '/confirm', {
          method: 'POST',
          body: {
            confirmationNote: document.getElementById('pr-confirm-note')?.value.trim() || '',
            ruleStatus: document.getElementById('pr-confirm-status')?.value,
            isLatestApplicable: Boolean(document.getElementById('pr-confirm-latest')?.checked),
          },
        });
        prSetFeedback('status', 'Baseline extraction confirmed.');
        await prLoadAndRender();
      } catch (err) {
        prSetFeedback('error', err.message || 'Could not confirm baseline');
        prRenderOnly();
      }
    };
  }

  const corrBtn = document.getElementById('pr-corr-submit');
  if (corrBtn && prState.selectedBaselineId) {
    corrBtn.onclick = async () => {
      try {
        await apiRequest('/api/baselines/' + encodeURIComponent(prState.selectedBaselineId) + '/corrections', {
          method: 'POST',
          body: {
            anchorKey: document.getElementById('pr-corr-anchor')?.value,
            fieldName: document.getElementById('pr-corr-field')?.value,
            correctedValue: document.getElementById('pr-corr-val')?.value || '',
            rationale: document.getElementById('pr-corr-rationale')?.value.trim() || '',
          },
        });
        prSetFeedback('status', 'Extraction correction recorded.');
        await prLoadAndRender();
      } catch (err) {
        prSetFeedback('error', err.message || 'Could not record correction');
        prRenderOnly();
      }
    };
  }

  const diffRunBtn = document.getElementById('pr-diff-run');
  if (diffRunBtn && prState.selectedBaselineId) {
    diffRunBtn.onclick = async () => {
      const otherId = document.getElementById('pr-diff-other')?.value;
      if (!otherId) return;
      try {
        prState.baselineDiff = await apiRequest(
          '/api/baselines/' + encodeURIComponent(prState.selectedBaselineId) + '/diff/' + encodeURIComponent(otherId)
        );
        prRenderOnly();
      } catch (err) {
        prSetFeedback('error', err.message || 'Baseline diff failed');
        prRenderOnly();
      }
    };
  }

  // Drafts & Review events
  const newDraftBtn = document.getElementById('pr-new-draft-btn');
  if (newDraftBtn) {
    newDraftBtn.onclick = async () => {
      const baseId = document.getElementById('pr-new-draft-base')?.value;
      const name = document.getElementById('pr-new-draft-name')?.value.trim();
      if (!baseId || !name) {
        prSetFeedback('error', 'Select a confirmed baseline and enter a draft name.');
        prRenderOnly();
        return;
      }
      try {
        const res = await apiRequest('/api/amendments', {
          method: 'POST',
          body: { workspaceId: ws.id, baselineEditionId: baseId, name, idempotencyKey: newIdempotencyKey() },
        });
        prState.selectedDraftId = res.draft.id;
        prSetFeedback('status', `Created draft "${res.draft.name}".`);
        await prLoadAndRender();
      } catch (err) {
        prSetFeedback('error', err.message || 'Could not create draft');
        prRenderOnly();
      }
    };
  }

  const draftSel = document.getElementById('pr-draft-select');
  if (draftSel) {
    draftSel.onchange = async () => {
      if (typeof disconnectCollab === 'function') disconnectCollab();
      prState.selectedDraftId = draftSel.value;
      prState.selectedProvisionUid = null;
      prState.liveEditProvisionUid = null;
      await prLoadAndRender();
    };
  }

  const redlineBtn = document.getElementById('pr-redline-toggle');
  if (redlineBtn) {
    redlineBtn.onclick = () => {
      prState.redlineMode = prState.redlineMode === 'redline' ? 'clean' : 'redline';
      prRenderOnly();
    };
  }

  const forkBtn = document.getElementById('pr-fork-btn');
  if (forkBtn && prState.selectedDraftId) {
    forkBtn.onclick = async () => {
      const name = document.getElementById('pr-fork-name')?.value.trim();
      if (!name) {
        prSetFeedback('error', 'Enter a name for the forked alternative.');
        prRenderOnly();
        return;
      }
      try {
        const res = await apiRequest('/api/amendments/' + encodeURIComponent(prState.selectedDraftId) + '/fork', {
          method: 'POST',
          body: { name },
        });
        if (typeof disconnectCollab === 'function') disconnectCollab();
        prState.selectedDraftId = res.draft.id;
        prSetFeedback('status', `Forked alternative "${res.draft.name}".`);
        await prLoadAndRender();
      } catch (err) {
        prSetFeedback('error', err.message || 'Could not fork draft');
        prRenderOnly();
      }
    };
  }

  const checkpointBtn = document.getElementById('pr-checkpoint-btn');
  if (checkpointBtn && prState.selectedDraftId) {
    checkpointBtn.onclick = async () => {
      try {
        await apiRequest('/api/amendments/' + encodeURIComponent(prState.selectedDraftId) + '/checkpoint', {
          method: 'POST',
          body: { summaryNote: 'Manual workspace checkpoint' },
        });
        prSetFeedback('status', 'Revision checkpoint created.');
        await prLoadAndRender();
      } catch (err) {
        prSetFeedback('error', err.message || 'Could not create checkpoint');
        prRenderOnly();
      }
    };
  }

  const openInsBtn = document.getElementById('pr-open-insert-btn');
  if (openInsBtn) {
    openInsBtn.onclick = () => {
      const f = document.getElementById('pr-insert-form');
      if (f) f.hidden = !f.hidden;
    };
  }
  const insCancelBtn = document.getElementById('pr-ins-cancel');
  if (insCancelBtn) {
    insCancelBtn.onclick = () => {
      const f = document.getElementById('pr-insert-form');
      if (f) f.hidden = true;
    };
  }
  const insSubmitBtn = document.getElementById('pr-ins-submit');
  if (insSubmitBtn && prState.draftDetail) {
    insSubmitBtn.onclick = async () => {
      const d = prState.draftDetail.draft;
      const refsRaw = document.getElementById('pr-ins-refs')?.value || '';
      const authorityRefs = refsRaw
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
        .map((citation) => ({ citation }));
      try {
        await apiRequest('/api/amendments/' + encodeURIComponent(d.id) + '/revisions', {
          method: 'POST',
          body: {
            expectedRevision: d.currentRevisionNumber,
            idempotencyKey: newIdempotencyKey(),
            summaryNote: 'Inserted provision',
            operations: [
              {
                type: 'insert',
                sectionNum: document.getElementById('pr-ins-sec')?.value.trim() || '',
                label: document.getElementById('pr-ins-label')?.value.trim() || '',
                afterProvisionUid: document.getElementById('pr-ins-after')?.value || null,
                text: document.getElementById('pr-ins-text')?.value || '',
                rationale: document.getElementById('pr-ins-rationale')?.value.trim() || '',
                authorityRefs,
              },
            ],
          },
        });
        prSetFeedback('status', 'Provision inserted.');
        await prLoadAndRender();
      } catch (err) {
        prSetFeedback('error', err.message || 'Insert failed');
        prRenderOnly();
      }
    };
  }

  document.querySelectorAll('.pr-focus-prov').forEach((btn) => {
    btn.onclick = () => {
      prState.selectedProvisionUid = btn.dataset.uid;
      prRenderOnly();
    };
  });

  document.querySelectorAll('.pr-live-edit-toggle').forEach((btn) => {
    btn.onclick = () => {
      const uid = btn.dataset.uid;
      prState.selectedProvisionUid = uid;
      prState.liveEditProvisionUid = prState.liveEditProvisionUid === uid ? null : uid;
      prRenderOnly();
      if (prState.liveEditProvisionUid && typeof sendPresence === 'function') {
        sendPresence(uid, 0, null);
      }
    };
  });

  const liveTa = document.getElementById('pr-live-textarea');
  if (liveTa) {
    const uid = liveTa.dataset.uid;
    liveTa.oninput = () => {
      if (typeof applyLocalTextEdit === 'function') applyLocalTextEdit(uid, liveTa.value);
      if (typeof sendPresence === 'function') sendPresence(uid, liveTa.selectionStart, liveTa.selectionEnd);
    };
    liveTa.onkeyup = liveTa.onclick = () => {
      if (typeof sendPresence === 'function') sendPresence(uid, liveTa.selectionStart, liveTa.selectionEnd);
    };
  }

  document.querySelectorAll('.pr-rev-edit-toggle').forEach((btn) => {
    btn.onclick = () => {
      const formEl = document.getElementById('pr-rev-form-' + btn.dataset.uid);
      if (formEl) formEl.hidden = !formEl.hidden;
    };
  });

  document.querySelectorAll('.pr-rev-commit').forEach((btn) => {
    btn.onclick = async () => {
      const uid = btn.dataset.uid;
      const formEl = document.getElementById('pr-rev-form-' + uid);
      const d = prState.draftDetail && prState.draftDetail.draft;
      if (!formEl || !d) return;
      const text = formEl.querySelector('.pr-rev-text')?.value ?? '';
      const label = formEl.querySelector('.pr-rev-label')?.value.trim();
      const rationale = formEl.querySelector('.pr-rev-rationale')?.value.trim() || '';
      const refsRaw = formEl.querySelector('.pr-rev-refs')?.value || '';
      const authorityRefs = refsRaw
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
        .map((citation) => ({ citation }));
      try {
        await apiRequest('/api/amendments/' + encodeURIComponent(d.id) + '/revisions', {
          method: 'POST',
          body: {
            expectedRevision: d.currentRevisionNumber,
            idempotencyKey: newIdempotencyKey(),
            summaryNote: rationale || 'Updated provision text',
            operations: [{ type: 'replace', provisionUid: uid, text, label, rationale, authorityRefs }],
          },
        });
        prSetFeedback('status', 'Revision saved.');
        await prLoadAndRender();
      } catch (err) {
        prSetFeedback('error', err.message || 'Could not save revision');
        prRenderOnly();
      }
    };
  });

  document.querySelectorAll('.pr-move-up').forEach((btn) => {
    btn.onclick = async () => {
      const uid = btn.dataset.uid;
      const d = prState.draftDetail && prState.draftDetail.draft;
      const list = prState.liveProvisions || [];
      const idx = list.findIndex((p) => p.provisionUid === uid);
      if (!d || idx <= 0) return;
      const afterProvisionUid = idx >= 2 ? list[idx - 2].provisionUid : null;
      try {
        await apiRequest('/api/amendments/' + encodeURIComponent(d.id) + '/revisions', {
          method: 'POST',
          body: {
            expectedRevision: d.currentRevisionNumber,
            idempotencyKey: newIdempotencyKey(),
            summaryNote: 'Reordered provision',
            operations: [{ type: 'reorder', provisionUid: uid, afterProvisionUid }],
          },
        });
        await prLoadAndRender();
      } catch (err) {
        prSetFeedback('error', err.message || 'Reorder failed');
        prRenderOnly();
      }
    };
  });

  document.querySelectorAll('.pr-delete-prov').forEach((btn) => {
    btn.onclick = async () => {
      const uid = btn.dataset.uid;
      const d = prState.draftDetail && prState.draftDetail.draft;
      if (!d) return;
      try {
        await apiRequest('/api/amendments/' + encodeURIComponent(d.id) + '/revisions', {
          method: 'POST',
          body: {
            expectedRevision: d.currentRevisionNumber,
            idempotencyKey: newIdempotencyKey(),
            summaryNote: 'Marked provision deleted',
            operations: [{ type: 'delete', provisionUid: uid, rationale: 'Removed in draft' }],
          },
        });
        prSetFeedback('status', 'Provision marked deleted.');
        await prLoadAndRender();
      } catch (err) {
        prSetFeedback('error', err.message || 'Delete failed');
        prRenderOnly();
      }
    };
  });

  document.querySelectorAll('.pr-restore-rev').forEach((btn) => {
    btn.onclick = async () => {
      const revId = btn.dataset.revId;
      const d = prState.draftDetail && prState.draftDetail.draft;
      if (!d || !revId) return;
      try {
        await apiRequest('/api/amendments/' + encodeURIComponent(d.id) + '/restore', {
          method: 'POST',
          body: {
            targetRevisionId: revId,
            expectedRevision: d.currentRevisionNumber,
            idempotencyKey: newIdempotencyKey(),
          },
        });
        prSetFeedback('status', 'Restored prior revision as a new forward revision.');
        await prLoadAndRender();
      } catch (err) {
        prSetFeedback('error', err.message || 'Restore failed');
        prRenderOnly();
      }
    };
  });

  const markReviewedBtn = document.getElementById('pr-mark-reviewed-btn');
  if (markReviewedBtn && prState.draftDetail) {
    markReviewedBtn.onclick = async () => {
      const d = prState.draftDetail.draft;
      try {
        await apiRequest('/api/amendments/' + encodeURIComponent(d.id) + '/review-cursor', {
          method: 'POST',
          body: { revisionId: d.currentRevisionId },
        });
        prSetFeedback('status', `Marked revision ${d.currentRevisionNumber} reviewed.`);
        await prLoadAndRender();
      } catch (err) {
        prSetFeedback('error', err.message || 'Could not update review cursor');
        prRenderOnly();
      }
    };
  }

  const resolveOffsetsForSelected = (quoteInput) => {
    const list = prState.liveProvisions || [];
    const prov = list.find((p) => p.provisionUid === prState.selectedProvisionUid) || list[0];
    if (!prov) return null;
    const text = String(prov.text || '');
    const q = (quoteInput || '').trim();
    if (!q) return { provisionUid: prov.provisionUid, startOffset: 0, endOffset: text.length };
    const idx = text.indexOf(q);
    if (idx === -1) return null;
    return { provisionUid: prov.provisionUid, startOffset: idx, endOffset: idx + q.length };
  };

  const createThreadBtn = document.getElementById('pr-create-thread-btn');
  if (createThreadBtn && prState.draftDetail) {
    createThreadBtn.onclick = async () => {
      const d = prState.draftDetail.draft;
      const body = document.getElementById('pr-thread-body')?.value.trim();
      const offsets = resolveOffsetsForSelected(document.getElementById('pr-anchor-quote')?.value);
      if (!offsets) {
        prSetFeedback('error', 'Target substring was not found in the selected provision text.');
        prRenderOnly();
        return;
      }
      if (!body) {
        prSetFeedback('error', 'Enter a comment to start the thread.');
        prRenderOnly();
        return;
      }
      try {
        await apiRequest('/api/amendments/' + encodeURIComponent(d.id) + '/threads', {
          method: 'POST',
          body: { ...offsets, body, isInternal: true },
        });
        prSetFeedback('status', 'Anchored thread created.');
        await prLoadAndRender();
      } catch (err) {
        prSetFeedback('error', err.message || 'Could not create thread');
        prRenderOnly();
      }
    };
  }

  const createSugBtn = document.getElementById('pr-create-sug-btn');
  if (createSugBtn && prState.draftDetail) {
    createSugBtn.onclick = async () => {
      const d = prState.draftDetail.draft;
      const suggestedText = document.getElementById('pr-sug-text')?.value ?? '';
      const rationale = document.getElementById('pr-sug-rationale')?.value.trim() || '';
      const offsets = resolveOffsetsForSelected(document.getElementById('pr-anchor-quote')?.value);
      if (!offsets) {
        prSetFeedback('error', 'Target substring was not found in the selected provision text.');
        prRenderOnly();
        return;
      }
      try {
        await apiRequest('/api/amendments/' + encodeURIComponent(d.id) + '/suggestions', {
          method: 'POST',
          body: { ...offsets, suggestedText, rationale },
        });
        prSetFeedback('status', 'Anchored wording suggestion created.');
        await prLoadAndRender();
      } catch (err) {
        prSetFeedback('error', err.message || 'Could not create suggestion');
        prRenderOnly();
      }
    };
  }

  document.querySelectorAll('.pr-reply-btn').forEach((btn) => {
    btn.onclick = async () => {
      const tid = btn.dataset.threadId;
      const inp = document.querySelector(`.pr-reply-input[data-thread-id="${CSS.escape(tid)}"]`);
      const body = inp ? inp.value.trim() : '';
      if (!body || !prState.selectedDraftId) return;
      try {
        await apiRequest(
          '/api/amendments/' + encodeURIComponent(prState.selectedDraftId) + '/threads/' + encodeURIComponent(tid) + '/comments',
          { method: 'POST', body: { body, isInternal: true } }
        );
        await prLoadAndRender();
      } catch (err) {
        prSetFeedback('error', err.message || 'Could not post reply');
        prRenderOnly();
      }
    };
  });

  document.querySelectorAll('.pr-resolve-btn').forEach((btn) => {
    btn.onclick = async () => {
      if (!prState.selectedDraftId) return;
      try {
        await apiRequest(
          '/api/amendments/' + encodeURIComponent(prState.selectedDraftId) + '/threads/' + encodeURIComponent(btn.dataset.threadId) + '/resolve',
          { method: 'POST', body: {} }
        );
        await prLoadAndRender();
      } catch (err) {
        prSetFeedback('error', err.message || 'Could not resolve thread');
        prRenderOnly();
      }
    };
  });

  document.querySelectorAll('.pr-reopen-btn').forEach((btn) => {
    btn.onclick = async () => {
      if (!prState.selectedDraftId) return;
      try {
        await apiRequest(
          '/api/amendments/' + encodeURIComponent(prState.selectedDraftId) + '/threads/' + encodeURIComponent(btn.dataset.threadId) + '/reopen',
          { method: 'POST', body: {} }
        );
        await prLoadAndRender();
      } catch (err) {
        prSetFeedback('error', err.message || 'Could not reopen thread');
        prRenderOnly();
      }
    };
  });

  const handleSuggestionDecision = async (sugId, decision) => {
    const d = prState.draftDetail && prState.draftDetail.draft;
    if (!d) return;
    const ratEl = document.querySelector(`.pr-sug-dec-rat[data-sug-id="${CSS.escape(sugId)}"]`);
    const decisionRationale = ratEl ? ratEl.value.trim() : '';
    if (!decisionRationale) {
      prSetFeedback('error', 'Decision rationale is required to accept or reject a suggestion.');
      prRenderOnly();
      return;
    }
    try {
      await apiRequest(
        '/api/amendments/' + encodeURIComponent(d.id) + '/suggestions/' + encodeURIComponent(sugId) + '/decision',
        {
          method: 'POST',
          body: {
            decision,
            expectedRevision: d.currentRevisionNumber,
            decisionRationale,
            idempotencyKey: newIdempotencyKey(),
          },
        }
      );
      prSetFeedback('status', `Suggestion ${decision === 'accept' ? 'accepted' : 'rejected'}.`);
      await prLoadAndRender();
    } catch (err) {
      prSetFeedback('error', err.message || 'Could not record suggestion decision');
      prRenderOnly();
    }
  };

  document.querySelectorAll('.pr-sug-accept').forEach((btn) => {
    btn.onclick = () => handleSuggestionDecision(btn.dataset.sugId, 'accept');
  });
  document.querySelectorAll('.pr-sug-reject').forEach((btn) => {
    btn.onclick = () => handleSuggestionDecision(btn.dataset.sugId, 'reject');
  });

  // Compare tab events
  const cmpRunBtn = document.getElementById('pr-cmp-run');
  if (cmpRunBtn) {
    cmpRunBtn.onclick = async () => {
      const leftVal = document.getElementById('pr-cmp-left')?.value || '';
      const rightDraftId = document.getElementById('pr-cmp-right')?.value || '';
      prState.compareLeft = leftVal;
      prState.compareRightDraftId = rightDraftId;
      const params = new URLSearchParams();
      if (leftVal.startsWith('base:')) params.set('baselineId', leftVal.slice(5));
      else if (leftVal.startsWith('draft:')) params.set('leftDraftId', leftVal.slice(6));
      if (rightDraftId) params.set('rightDraftId', rightDraftId);
      try {
        prState.compareResult = await apiRequest('/api/amendments/compare?' + params.toString());
        prRenderOnly();
      } catch (err) {
        prSetFeedback('error', err.message || 'Comparison failed');
        prRenderOnly();
      }
    };
  }
  const cmpModeBtn = document.getElementById('pr-cmp-mode');
  if (cmpModeBtn) {
    cmpModeBtn.onclick = () => {
      prState.redlineMode = prState.redlineMode === 'redline' ? 'clean' : 'redline';
      prRenderOnly();
    };
  }

  // Rule Lab events
  const rlBaseSel = document.getElementById('pr-rl-base');
  if (rlBaseSel) {
    rlBaseSel.onchange = async () => {
      prState.selectedBaselineId = rlBaseSel.value;
      await prLoadAndRender();
    };
  }
  const rlSeedBtn = document.getElementById('pr-rl-seed');
  if (rlSeedBtn) {
    rlSeedBtn.onclick = async () => {
      try {
        const res = await apiRequest('/api/rule-lab/scenarios/seed-defaults', {
          method: 'POST',
          body: { workspaceId: ws.id, baselineEditionId: prState.selectedBaselineId },
        });
        prSetFeedback('status', `Seeded ${res.newlySeededCount} default synthetic scenario(s).`);
        await prLoadAndRender();
      } catch (err) {
        prSetFeedback('error', err.message || 'Could not seed scenarios');
        prRenderOnly();
      }
    };
  }
  const rlRefreshBtn = document.getElementById('pr-rl-refresh-cmp');
  if (rlRefreshBtn) {
    rlRefreshBtn.onclick = async () => {
      prState.ruleLabDraftIds = [...document.querySelectorAll('.pr-rl-draft-cb:checked')].map((cb) => cb.value);
      await prLoadAndRender();
    };
  }
  document.querySelectorAll('.pr-rl-save-assess').forEach((btn) => {
    btn.onclick = async () => {
      const box = btn.closest('.pr-stack');
      const assessmentState = box.querySelector('.pr-rl-state')?.value || 'assessed';
      const outcomeLabel = box.querySelector('.pr-rl-outcome')?.value.trim() || '';
      const reviewerNotes = box.querySelector('.pr-rl-notes')?.value.trim() || '';
      const targetType = btn.dataset.targetType;
      try {
        await apiRequest('/api/rule-lab/assessments', {
          method: 'PUT',
          body: {
            scenarioId: btn.dataset.scenarioId,
            targetType,
            baselineEditionId: prState.selectedBaselineId,
            draftId: targetType === 'draft_revision' ? btn.dataset.draftId : null,
            revisionId: targetType === 'draft_revision' ? btn.dataset.revisionId : null,
            assessmentState,
            outcomeLabel,
            reviewerNotes,
          },
        });
        prSetFeedback('status', 'Manual reviewer assessment saved.');
        await prLoadAndRender();
      } catch (err) {
        prSetFeedback('error', err.message || 'Could not save assessment');
        prRenderOnly();
      }
    };
  });
  const rlCreateBtn = document.getElementById('pr-rl-create-btn');
  if (rlCreateBtn) {
    rlCreateBtn.onclick = async () => {
      const title = document.getElementById('pr-rl-new-title')?.value.trim();
      const category = document.getElementById('pr-rl-new-cat')?.value || 'custom';
      const citedRaw = document.getElementById('pr-rl-new-cited')?.value || '';
      const expectedOutcome = document.getElementById('pr-rl-new-outcome')?.value.trim() || '';
      const factsSummary = document.getElementById('pr-rl-new-facts')?.value.trim() || '';
      const citedProvisions = citedRaw
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
        .map((anchorKey) => ({ anchorKey, citation: '555 CMR ' + anchorKey }));
      try {
        await apiRequest('/api/rule-lab/scenarios', {
          method: 'POST',
          body: {
            workspaceId: ws.id,
            baselineEditionId: prState.selectedBaselineId,
            title,
            category,
            facts: { summary: factsSummary },
            citedProvisions,
            assumptions: [],
            expectedOutcome,
            isSynthetic: true,
          },
        });
        prSetFeedback('status', 'Created synthetic Rule Lab scenario.');
        await prLoadAndRender();
      } catch (err) {
        prSetFeedback('error', err.message || 'Could not create scenario');
        prRenderOnly();
      }
    };
  }

  // Approval & Export events
  const apDraftSel = document.getElementById('pr-ap-draft-select');
  if (apDraftSel) {
    apDraftSel.onchange = async () => {
      prState.selectedDraftId = apDraftSel.value;
      await prLoadAndRender();
    };
  }
  const apSubmitBtn = document.getElementById('pr-ap-submit');
  if (apSubmitBtn && prState.approvalStatus) {
    apSubmitBtn.onclick = async () => {
      const approvalNote = document.getElementById('pr-ap-note')?.value.trim() || '';
      const exceptions = [];
      document.querySelectorAll('.pr-exc-input').forEach((inp) => {
        const rat = inp.value.trim();
        if (rat) {
          exceptions.push({
            itemType: inp.dataset.itemType,
            itemId: inp.dataset.itemId,
            rationale: rat,
          });
        }
      });
      try {
        await apiRequest('/api/amendments/' + encodeURIComponent(prState.selectedDraftId) + '/approve', {
          method: 'POST',
          body: {
            revisionId: prState.approvalStatus.currentRevisionId,
            approvalNote,
            exceptions,
          },
        });
        prSetFeedback('status', 'Fixed revision approved.');
        await prLoadAndRender();
      } catch (err) {
        prSetFeedback('error', err.message || 'Approval failed');
        prRenderOnly();
      }
    };
  }
  const expBtn = document.getElementById('pr-exp-btn');
  if (expBtn && prState.selectedDraftId) {
    expBtn.onclick = async () => {
      const requireApproved = Boolean(document.getElementById('pr-exp-req-ap')?.checked);
      const includeInternalComments = Boolean(document.getElementById('pr-exp-internal')?.checked);
      try {
        await apiRequest('/api/amendments/' + encodeURIComponent(prState.selectedDraftId) + '/export', {
          method: 'POST',
          body: { requireApproved, includeInternalComments },
        });
        prSetFeedback('status', 'Generated OOXML DOCX package and manifest.');
        await prLoadAndRender();
      } catch (err) {
        prSetFeedback('error', err.message || 'Export failed');
        prRenderOnly();
      }
    };
  }

  prRenderPresenceAndSyncDom();
  prRenderConflictBannerDom();
}

function prRenderOnly() {
  const ws = prActiveWorkspace();
  if (!ws) {
    view.innerHTML = `<div class="pr-wrap"><section class="panel pad"><h1>POST Review</h1><p class="muted">No accessible workspace found for your account.</p></section></div>`;
    return;
  }
  let bodyHtml = '';
  if (prState.subtab === 'baselines') bodyHtml = prRenderBaselinesTab(ws);
  else if (prState.subtab === 'drafts') bodyHtml = prRenderDraftsTab(ws);
  else if (prState.subtab === 'compare') bodyHtml = prRenderCompareTab();
  else if (prState.subtab === 'rule-lab') bodyHtml = prRenderRuleLabTab(ws);
  else if (prState.subtab === 'approval') bodyHtml = prRenderApprovalTab(ws);

  view.innerHTML = `<div class="pr-wrap" id="post-review-root">${prRenderSubnav(ws)}${bodyHtml}</div>`;
  prWireEvents(ws);
}

async function prLoadAndRender() {
  const expectedHash = location.hash.slice(1);
  if (expectedHash !== 'post-review' && !expectedHash.startsWith('post-review/')) return;
  try {
    await prFetchWorkspaceData();
  } catch (err) {
    prSetFeedback('error', err.message || 'Failed to load workspace review data');
  }
  if (location.hash.slice(1) !== expectedHash) return;
  prRenderOnly();
}

async function postReviewView(hash) {
  syncReader = null;
  if (typeof modal !== 'undefined' && modal && modal.open) modal.close();
  if (typeof input !== 'undefined' && input) input.value = '';

  if (authState.staticMode) {
    resetPostReviewState();
    view.innerHTML = `<div class="auth-wrap stack"><h1>POST 555 CMR 3.00 Review</h1>
      <section class="panel pad stack">
        <p class="muted">Private regulatory baseline verification, co-editing, and DOCX exports are unavailable in static offline mode.</p>
        <div class="row"><a class="btn primary" href="#library">Return to public library</a></div>
      </section></div>`;
    return;
  }

  if (!isSignedIn() || syncState.status === 'expired-session') {
    resetPostReviewState();
    view.innerHTML = `<div class="auth-wrap stack"><h1>POST 555 CMR 3.00 Review</h1>
      <section class="panel pad stack">
        <p class="muted">Sign in to an authorized Town workspace account to inspect proposed POST 555 CMR 3.00 baselines, draft alternatives, and export review packages.</p>
        <div class="row"><a class="btn primary" href="#account">Sign in</a><a class="btn" href="#library">Public library</a></div>
      </section></div>`;
    return;
  }

  const parsed = prParseRoute(hash);
  if (parsed.draftId) prState.selectedDraftId = parsed.draftId;
  if (parsed.subtab) prState.subtab = parsed.subtab;

  view.innerHTML = `<div class="pr-wrap"><section class="panel pad"><p class="muted">Loading POST 555 CMR 3.00 workspace…</p></section></div>`;
  await prLoadAndRender();
}
