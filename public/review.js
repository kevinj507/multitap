// The report's review cycle, screen part (Multitap #13993; Kevin, 2026-11-30).
// The reader shows a bar above the report — the version, Comments, and for the
// graph's owner two buttons: Respond (a fresh Claude Code session answers the
// open threads inside them; the report is not changed) and Update report (a
// fresh session rewrites only what the resolved threads concern, as a new
// version) — and History. People with edit rights select a passage to
// comment; a thread stays open until a person presses Resolve. Comments and
// History are both for people with edit rights; a view-only reader sees the
// current version only.
//
// The pure logic (anchors, re-finding a passage, button states, the safe
// rendering of a comment) is reader-review.js, tested in
// tests/reader-review.test.js. This file only touches the DOM; it takes a ctx
// from app.js so it never reaches for app.js globals. index.html hangs it on
// window.ReportReview.

import * as RR from '/reader-review.js';

const BLOCK_SEL = 'p, li, h1, h2, h3, h4, h5, h6, td, th, blockquote, pre, figcaption, caption, dt, dd, summary, div';

let ctx = null;          // from app.js; null when detached
let state = null;        // {review, threads, versions, version, head, viewing}
let model = null;        // {text, nodeIdx, rawOff, nodes, sections, nodeRange}
let refreshTimer = null;
let listeners = [];
let panelTab = 'comments';
let threadFilter = 'open';
let focusThreadId = null;

// ---- small DOM helpers ------------------------------------------------------------

function el(tag, attrs = {}, children = []) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === 'class') e.className = v;
    else if (k === 'text') e.textContent = v;
    else if (k === 'html') e.innerHTML = v; // only RR.commentHtml output, which escapes first
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else e.setAttribute(k, v === true ? '' : v);
  }
  for (const c of [].concat(children)) if (c != null) e.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
  return e;
}

function on(target, type, fn, opts) {
  target.addEventListener(type, fn, opts);
  listeners.push(() => target.removeEventListener(type, fn, opts));
}

function when(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  const mins = Math.round((Date.now() - d.getTime()) / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins} min ago`;
  if (mins < 60 * 24) return `${Math.round(mins / 60)} h ago`;
  return d.toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
}

async function call(method, path, body) {
  const init = { method, headers: ctx.writeHeaders() };
  if (body !== undefined) init.body = JSON.stringify(body);
  const res = await ctx.authedFetch(`${ctx.apiBase()}${path}`, init);
  let data = null;
  try { data = await res.json(); } catch {}
  if (!res.ok) throw new Error((data && (data.error || data.message)) || `status ${res.status}`);
  return data;
}

async function read(path) {
  const res = await ctx.authedFetch(`${ctx.apiBase()}${path}`, { headers: ctx.writeHeaders(), cache: 'no-store' });
  if (!res.ok) return null;
  return res.json();
}

// ---- the text model of the rendered report -----------------------------------------

function blockOf(node, root, ids) {
  let b = node.parentElement ? node.parentElement.closest(BLOCK_SEL) : null;
  if (!b || !root.contains(b)) b = root;
  if (!ids.has(b)) ids.set(b, ids.size + 1);
  return ids.get(b);
}

function buildModel(root) {
  const ids = new Map();
  const segs = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
    acceptNode(n) {
      if (n.nodeType === 1) {
        return n.matches('sup.reader-cite, script, style, svg, .rr-ui') ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_SKIP;
      }
      return NodeFilter.FILTER_ACCEPT;
    },
  });
  let n;
  while ((n = walker.nextNode())) segs.push({ text: n.nodeValue, node: n, block: blockOf(n, root, ids) });
  const m = RR.buildTextModel(segs);
  // Where each text node's characters sit in the model.
  const nodeRange = new Map();
  for (let i = 0; i < m.nodeIdx.length; i++) {
    const ni = m.nodeIdx[i];
    if (ni < 0) continue;
    const node = m.nodes[ni];
    const r = nodeRange.get(node);
    if (r) r[1] = i + 1; else nodeRange.set(node, [i, i + 1]);
  }
  // Headings h2–h4 → sections.
  const headings = [];
  for (const h of root.querySelectorAll('h2, h3, h4')) {
    const tw = document.createTreeWalker(h, NodeFilter.SHOW_TEXT);
    let t;
    let start = null;
    while ((t = tw.nextNode())) {
      const r = nodeRange.get(t);
      if (r) { start = r[0]; break; }
    }
    if (start == null) continue;
    let end = m.text.indexOf('\n', start);
    if (end < 0) end = m.text.length;
    headings.push({ level: Number(h.tagName[1]), text: m.text.slice(start, end), start });
  }
  m.sections = RR.sectionsFrom(headings, m.text.length);
  m.nodeRange = nodeRange;
  return m;
}

// A DOM boundary point → a model offset.
function offsetOf(node, offset, root) {
  if (node.nodeType !== 3) {
    // An element boundary: the first text node at or after it.
    const child = node.childNodes[offset] || null;
    const tw = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    tw.currentNode = child || node;
    let t = child && child.nodeType === 3 ? child : tw.nextNode();
    while (t && !model.nodeRange.has(t)) t = tw.nextNode();
    if (!t) return model.text.length;
    return model.nodeRange.get(t)[0];
  }
  const r = model.nodeRange.get(node);
  if (!r) {
    const tw = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    tw.currentNode = node;
    let t = tw.nextNode();
    while (t && !model.nodeRange.has(t)) t = tw.nextNode();
    return t ? model.nodeRange.get(t)[0] : model.text.length;
  }
  for (let i = r[0]; i < r[1]; i++) if (model.rawOff[i] >= offset) return i;
  return r[1];
}

// ---- highlights -------------------------------------------------------------------

function clearHighlights() {
  if (!ctx) return;
  const body = ctx.bodyEl();
  if (!body) return;
  for (const mark of [...body.querySelectorAll('mark.rr-hl')]) {
    const parent = mark.parentNode;
    while (mark.firstChild) parent.insertBefore(mark.firstChild, mark);
    parent.removeChild(mark);
    parent.normalize();
  }
}

function wrapRange(start, end, thread, kind) {
  // Group the model's characters by text node, then wrap each piece.
  const pieces = [];
  for (let i = start; i < end; i++) {
    const ni = model.nodeIdx[i];
    if (ni < 0) continue;
    const node = model.nodes[ni];
    const last = pieces[pieces.length - 1];
    if (last && last.node === node) last.to = model.rawOff[i] + 1;
    else pieces.push({ node, from: model.rawOff[i], to: model.rawOff[i] + 1 });
  }
  for (const p of pieces.reverse()) {
    const len = p.node.nodeValue.length;
    const from = Math.min(p.from, len);
    const to = Math.min(p.to, len);
    if (to <= from) continue;
    const mid = from > 0 ? p.node.splitText(from) : p.node;
    if (to - from < mid.nodeValue.length) mid.splitText(to - from);
    const mark = el('mark', { class: `rr-hl rr-hl-${kind}`, 'data-thread': String(thread.id), title: 'Open the comment' });
    mid.parentNode.insertBefore(mark, mid);
    mark.appendChild(mid);
  }
}

function placeThreads() {
  clearHighlights();
  if (!state || state.viewing || !state.threads) return;
  const body = ctx.bodyEl();
  if (!body) return;
  model = buildModel(body);
  for (const t of state.threads) t._place = RR.locateAnchor(model.text, model.sections, t.anchor);
  // Wrap from the end of the text backwards so earlier offsets stay valid.
  const placed = state.threads
    .filter((t) => t._place && (t._place.state === 'attached' || t._place.state === 'changed') && (t.status === 'open' || threadFilter !== 'open'))
    .sort((a, b) => b._place.start - a._place.start);
  for (const t of placed) wrapRange(t._place.start, t._place.end, t, t.status === 'resolved' ? 'resolved' : t._place.state);
  model = buildModel(body);
}

// ---- the bar ----------------------------------------------------------------------

function bar() { return document.getElementById('reader-review-bar'); }

function paintBar() {
  const b = bar();
  if (!b || !state) return;
  b.innerHTML = '';
  b.classList.remove('hidden');
  const r = state.review || {};
  const left = el('div', { class: 'rr-bar-left' });
  if (state.viewing) {
    left.appendChild(el('span', { class: 'rr-viewing', text: `Viewing version ${state.version} of ${state.head}` }));
    left.appendChild(el('button', { class: 'rr-btn rr-btn-ghost', type: 'button', text: 'Back to latest', onclick: () => ctx.showVersion(null) }));
    if (r.is_owner) {
      left.appendChild(el('button', { class: 'rr-btn', type: 'button', text: 'Restore this version', onclick: () => restoreVersion(state.version) }));
    }
  } else if (state.head) {
    left.appendChild(el('span', { class: 'rr-version', text: `Version ${state.head}` }));
  }
  b.appendChild(left);
  const right = el('div', { class: 'rr-bar-right' });
  const s = RR.buttonStates(r);
  const job = (j) => (j && j.status === 'approved' ? 'Queued…' : null);
  if (s.comments.visible) {
    right.appendChild(el('button', { class: 'rr-btn rr-btn-ghost', type: 'button', text: s.comments.label, onclick: () => openPanel('comments') }));
  }
  if (s.respond.visible) {
    right.appendChild(el('button', {
      class: `rr-btn${s.respond.busy ? ' is-busy' : ''}`, type: 'button', title: s.respond.title,
      disabled: !s.respond.enabled || state.viewing, text: job(r.respond_job) || s.respond.label, onclick: () => startJob('respond'),
    }));
  }
  if (s.update.visible) {
    right.appendChild(el('button', {
      class: `rr-btn rr-btn-primary${s.update.busy ? ' is-busy' : ''}`, type: 'button', title: s.update.title,
      disabled: !s.update.enabled || state.viewing, text: job(r.update_job) || s.update.label, onclick: () => startJob('update'),
    }));
  }
  if (s.history.visible) {
    right.appendChild(el('button', { class: 'rr-btn rr-btn-ghost', type: 'button', text: 'History', onclick: () => openPanel('history') }));
  }
  b.appendChild(right);
  // A job that failed lately says so, once, under the bar.
  for (const [k, word] of [['respond_job', 'Respond'], ['update_job', 'Update']]) {
    const j = r[k];
    if (j && j.status === 'failed' && j.finished_at && Date.now() - new Date(j.finished_at).getTime() < 24 * 3600e3) {
      b.appendChild(el('div', { class: 'rr-bar-note', text: `${word} failed ${when(j.finished_at)}: ${String(j.error || '').slice(0, 300)}` }));
    }
  }
}

async function startJob(which) {
  const words = which === 'respond'
    ? { title: 'Answer the open threads?', body: 'A fresh Claude Code session reads the graph, the report and each open thread, and replies inside the thread. The report is not changed. This uses a model run.', ok: 'Respond' }
    : { title: 'Update the report?', body: 'A fresh Claude Code session rewrites only what the resolved threads concern and saves a new version; the rest stays as it is. Every earlier version is kept. This uses a model run.', ok: 'Update report' };
  const ok = await ctx.confirm({ title: words.title, body: words.body, okText: words.ok, cancelText: 'Cancel' });
  if (!ok) return;
  try {
    await call('POST', `/report/${which}`);
    ctx.showHint(which === 'respond' ? 'Started: answers will appear in the threads.' : 'Started: the new version will appear here when it is saved.');
  } catch (err) {
    ctx.showHint(`Could not start: ${err.message}`);
  }
  refresh();
}

async function restoreVersion(n) {
  const ok = await ctx.confirm({ title: `Restore version ${n}?`, body: 'Its text becomes a new version on top of the history; nothing is deleted, comments included.', okText: 'Restore', cancelText: 'Cancel' });
  if (!ok) return;
  try {
    await call('POST', `/report/versions/${n}/restore`);
    ctx.showHint(`Version ${n} restored as a new version.`);
    ctx.showVersion(null);
  } catch (err) {
    ctx.showHint(`Could not restore: ${err.message}`);
  }
}

// ---- the panel --------------------------------------------------------------------

function panel() { return document.getElementById('reader-review-panel'); }

function openPanel(tab) {
  panelTab = tab;
  const p = panel();
  if (!p) return;
  p.classList.remove('hidden');
  document.body.classList.add('rr-panel-open');
  if (tab === 'history') loadVersions();
  paintPanel();
}

function closePanel() {
  const p = panel();
  if (p) p.classList.add('hidden');
  document.body.classList.remove('rr-panel-open');
  focusThreadId = null;
}

function paintPanel() {
  const p = panel();
  if (!p || p.classList.contains('hidden') || !state) return;
  p.innerHTML = '';
  const canComment = !!(state.review && state.review.can_comment);
  if (state.review && !canComment) { closePanel(); return; }
  const tabs = el('div', { class: 'rr-tabs' }, [
    canComment ? el('button', { type: 'button', class: `rr-tab${panelTab === 'comments' ? ' is-active' : ''}`, text: 'Comments', onclick: () => { panelTab = 'comments'; paintPanel(); } }) : null,
    el('button', { type: 'button', class: `rr-tab${panelTab === 'history' ? ' is-active' : ''}`, text: 'History', onclick: () => { panelTab = 'history'; loadVersions(); paintPanel(); } }),
    el('button', { type: 'button', class: 'rr-close', title: 'Close', 'aria-label': 'Close', text: '×', onclick: closePanel }),
  ]);
  p.appendChild(tabs);
  if (panelTab === 'history' || !canComment) p.appendChild(historyList());
  else p.appendChild(threadList());
}

function threadList() {
  const wrap = el('div', { class: 'rr-threads' });
  const threads = state.threads || [];
  const counts = { open: 0, resolved: 0 };
  for (const t of threads) counts[t.status] = (counts[t.status] || 0) + 1;
  wrap.appendChild(el('div', { class: 'rr-filter' }, ['open', 'resolved', 'all'].map((f) =>
    el('button', { type: 'button', class: `rr-chip${threadFilter === f ? ' is-active' : ''}`,
      text: f === 'all' ? `All ${threads.length}` : `${f[0].toUpperCase()}${f.slice(1)} ${counts[f] || 0}`,
      onclick: () => { threadFilter = f; placeThreads(); paintPanel(); } }))));
  if (!state.viewing) {
    wrap.appendChild(el('p', { class: 'rr-help', text: 'Select text in the report to comment on it.' }));
    wrap.appendChild(el('button', { type: 'button', class: 'rr-link', text: 'Comment on the whole report', onclick: () => openComposer(null) }));
  }
  const shown = threads.filter((t) => threadFilter === 'all' || t.status === threadFilter);
  // Report order: placed threads by position, then whole-report, then outdated.
  const rank = (t) => (t._place && t._place.start != null && (t._place.state === 'attached' || t._place.state === 'changed') ? t._place.start : (t.anchor ? 1e12 : -1));
  shown.sort((a, b) => rank(a) - rank(b) || Number(a.id) - Number(b.id));
  if (!shown.length) wrap.appendChild(el('p', { class: 'rr-empty', text: threadFilter === 'resolved' ? 'No resolved threads.' : 'No open threads.' }));
  for (const t of shown) wrap.appendChild(threadCard(t));
  return wrap;
}

function placeWords(t) {
  const p = t._place;
  if (!t.anchor) return { cls: 'general', text: 'On the whole report' };
  if (state.viewing || !p) return null;
  if (p.state === 'changed') return { cls: 'changed', text: 'The passage has changed since this comment' };
  if (p.state === 'suggested') return { cls: 'outdated', text: `Outdated — the passage may now read: “${model.text.slice(p.start, p.end).slice(0, 160)}”` };
  if (p.state === 'outdated') return { cls: 'outdated', text: 'Outdated — the passage is no longer in the report' };
  return null;
}

function authorWords(c) {
  if (c.author_kind === 'job') return 'Claude (Multitap job)';
  return c.author_name || (c.author_kind === 'anonymous' ? 'Anonymous' : 'Someone');
}

function threadCard(t) {
  const card = el('article', { class: `rr-thread rr-thread-${t.status}${focusThreadId != null && String(focusThreadId) === String(t.id) ? ' is-focus' : ''}`, 'data-thread': String(t.id) });
  if (t.anchor && t.anchor.quote) {
    card.appendChild(el('blockquote', {
      class: `rr-quote${t._place && t._place.state === 'outdated' ? ' is-outdated' : ''}`,
      text: t.anchor.quote.exact,
      title: 'Show in the report',
      onclick: () => scrollToThread(t.id),
    }));
    const path = (t.anchor.section && t.anchor.section.path) || [];
    if (path.length) card.appendChild(el('div', { class: 'rr-path', text: path.join(' › ') }));
  }
  const pw = placeWords(t);
  if (pw) card.appendChild(el('div', { class: `rr-place rr-place-${pw.cls}`, text: pw.text }));
  for (const c of t.comments || []) {
    card.appendChild(el('div', { class: `rr-comment rr-by-${c.author_kind}` }, [
      el('div', { class: 'rr-meta' }, [el('strong', { text: authorWords(c) }), ` · ${when(c.created_at)}`]),
      el('div', { class: 'rr-body', html: RR.commentHtml(c.body) }),
    ]));
  }
  if (t.status === 'resolved') {
    const bits = [`Resolved by ${t.resolved_by_name || 'someone'} ${when(t.resolved_at)}`];
    if (t.used_in_version) bits.push(`used in version ${t.used_in_version}`);
    else bits.push('waiting for the next update');
    card.appendChild(el('div', { class: 'rr-resolved-note', text: bits.join(' · ') }));
  }
  const canComment = state.review && state.review.can_comment;
  if (canComment && !state.viewing) {
    const ta = el('textarea', { class: 'rr-input', rows: '2', placeholder: t.status === 'resolved' ? 'Reply (reopen to discuss further)' : 'Reply' });
    const actions = el('div', { class: 'rr-actions' }, [
      el('button', { type: 'button', class: 'rr-btn', text: 'Reply', onclick: async () => {
        const body = ta.value.trim();
        if (!body) return;
        try { await call('POST', `/report/threads/${t.id}/comments`, { body }); ta.value = ''; refresh(); } catch (err) { ctx.showHint(`Could not reply: ${err.message}`); }
      } }),
      t.status === 'open'
        ? el('button', { type: 'button', class: 'rr-btn rr-btn-ghost', text: 'Resolve', title: 'Mark this thread done; the next Update report uses it', onclick: () => setStatus(t, 'resolve') })
        : el('button', { type: 'button', class: 'rr-btn rr-btn-ghost', text: 'Reopen', onclick: () => setStatus(t, 'reopen') }),
    ]);
    card.appendChild(ta);
    card.appendChild(actions);
  }
  return card;
}

async function setStatus(t, verb) {
  try { await call('POST', `/report/threads/${t.id}/${verb}`); refresh(); } catch (err) { ctx.showHint(`Could not ${verb}: ${err.message}`); }
}

function scrollToThread(id) {
  focusThreadId = id;
  const body = ctx.bodyEl();
  const mark = body && body.querySelector(`mark.rr-hl[data-thread="${id}"]`);
  if (mark) {
    mark.scrollIntoView({ behavior: 'smooth', block: 'center' });
    for (const m of body.querySelectorAll(`mark.rr-hl[data-thread="${id}"]`)) {
      m.classList.add('is-flash');
      setTimeout(() => m.classList.remove('is-flash'), 1600);
    }
  }
  paintPanel();
}

async function loadVersions() {
  const list = await read('/report/versions');
  if (!state) return;
  state.versions = Array.isArray(list) ? list : [];
  if (panelTab === 'history') paintPanel();
}

function historyList() {
  const wrap = el('div', { class: 'rr-history' });
  const vs = state.versions;
  if (!vs) { wrap.appendChild(el('p', { class: 'rr-empty', text: 'Loading…' })); return wrap; }
  if (!vs.length) { wrap.appendChild(el('p', { class: 'rr-empty', text: 'No versions yet.' })); return wrap; }
  const isOwner = state.review && state.review.is_owner;
  for (const v of vs) {
    const current = (state.viewing ? state.version : state.head) === v.version;
    const by = v.author_kind === 'job' ? 'Claude (Multitap job)' : (v.author_name || v.author_kind);
    const row = el('div', { class: `rr-version-row${current ? ' is-current' : ''}` }, [
      el('div', { class: 'rr-version-head' }, [
        el('strong', { text: `Version ${v.version}` }),
        ` · ${RR.reasonWords(v)} · ${when(v.created_at)}`,
      ]),
      el('div', { class: 'rr-meta', text: [by, v.label, v.threads_used_count ? `${v.threads_used_count} thread${v.threads_used_count === 1 ? '' : 's'} used` : null, v.words ? `${v.words.toLocaleString()} words` : null].filter(Boolean).join(' · ') }),
    ]);
    if (v.response) {
      const det = el('details', { class: 'rr-response' }, [el('summary', { text: 'Response to the review' }), el('div', { class: 'rr-body', html: RR.commentHtml(v.response) })]);
      row.appendChild(det);
    }
    const acts = el('div', { class: 'rr-actions' });
    if (!current) acts.appendChild(el('button', { type: 'button', class: 'rr-btn rr-btn-ghost', text: v.version === state.head ? 'View latest' : 'View', onclick: () => ctx.showVersion(v.version === state.head ? null : v.version) }));
    if (isOwner && v.version !== state.head) acts.appendChild(el('button', { type: 'button', class: 'rr-btn rr-btn-ghost', text: 'Restore', onclick: () => restoreVersion(v.version) }));
    if (acts.childNodes.length) row.appendChild(acts);
    wrap.appendChild(row);
  }
  return wrap;
}

// ---- commenting on a selection ----------------------------------------------------

let floatBtn = null;
let composer = null;
let pendingAnchor = null;

function hideFloat() { if (floatBtn) { floatBtn.remove(); floatBtn = null; } }
function hideComposer() { if (composer) { composer.remove(); composer = null; } pendingAnchor = null; }

function anchorFromSelection() {
  const sel = window.getSelection();
  const body = ctx && ctx.bodyEl();
  if (!sel || sel.rangeCount === 0 || sel.isCollapsed || !body) return null;
  const range = sel.getRangeAt(0);
  if (!body.contains(range.commonAncestorContainer)) return null;
  model = buildModel(body);
  const start = offsetOf(range.startContainer, range.startOffset, body);
  const end = offsetOf(range.endContainer, range.endOffset, body);
  if (end <= start) return null;
  // The nodes: citations inside the selection, else in its paragraph.
  let ids = [];
  let from = 'none';
  for (const a of body.querySelectorAll('sup.reader-cite a.cite-ref')) {
    if (range.intersectsNode(a)) ids.push(a.dataset.nodeId);
  }
  if (ids.length) from = 'selection';
  else {
    const start0 = range.startContainer.nodeType === 3 ? range.startContainer.parentElement : range.startContainer;
    const block = start0 && start0.closest(BLOCK_SEL);
    if (block && body.contains(block)) {
      ids = [...block.querySelectorAll('sup.reader-cite a.cite-ref')].map((a) => a.dataset.nodeId);
      if (ids.length) from = 'paragraph';
    }
  }
  const anchor = RR.makeAnchor(model.text, start, end, model.sections, ids, from);
  return anchor ? { anchor, rect: range.getBoundingClientRect() } : null;
}

function onSelectionEnd() {
  setTimeout(() => {
    if (!ctx || !state || state.viewing || !(state.review && state.review.can_comment) || composer) return;
    const got = anchorFromSelection();
    hideFloat();
    if (!got) return;
    floatBtn = el('button', { type: 'button', class: 'rr-float rr-ui', text: 'Comment', onmousedown: (e) => e.preventDefault(), onclick: () => { hideFloat(); openComposer(got.anchor, got.rect); } });
    floatBtn.style.top = `${Math.max(8, got.rect.top - 40)}px`;
    floatBtn.style.left = `${Math.min(window.innerWidth - 110, Math.max(8, got.rect.left + got.rect.width / 2 - 45))}px`;
    document.body.appendChild(floatBtn);
  }, 0);
}

function openComposer(anchor, rect) {
  hideComposer();
  pendingAnchor = anchor;
  const ta = el('textarea', { class: 'rr-input', rows: '4', placeholder: 'Your comment or question' });
  composer = el('div', { class: 'rr-composer rr-ui', role: 'dialog', 'aria-label': 'New comment' }, [
    anchor ? el('blockquote', { class: 'rr-quote', text: anchor.quote.exact.slice(0, 400) }) : el('div', { class: 'rr-place rr-place-general', text: 'On the whole report' }),
    ta,
    el('div', { class: 'rr-actions' }, [
      el('button', { type: 'button', class: 'rr-btn rr-btn-ghost', text: 'Cancel', onclick: hideComposer }),
      el('button', { type: 'button', class: 'rr-btn rr-btn-primary', text: 'Comment', onclick: async () => {
        const body = ta.value.trim();
        if (!body) { ta.focus(); return; }
        try {
          const t = await call('POST', '/report/threads', { anchor: pendingAnchor, body });
          hideComposer();
          window.getSelection()?.removeAllRanges();
          focusThreadId = t ? String(t.id) : null;
          threadFilter = 'open';
          await refresh();
          openPanel('comments');
        } catch (err) { ctx.showHint(`Could not comment: ${err.message}`); }
      } }),
    ]),
  ]);
  if (rect && window.innerWidth > 720) {
    composer.style.top = `${Math.min(window.innerHeight - 260, Math.max(8, rect.bottom + 8))}px`;
    composer.style.left = `${Math.min(window.innerWidth - 380, Math.max(8, rect.left))}px`;
  } else {
    composer.classList.add('is-docked');
  }
  document.body.appendChild(composer);
  ta.focus();
}

// ---- the life of the module ---------------------------------------------------------

async function refresh() {
  if (!ctx || !state) return;
  const review = await read('/report/review');
  if (!ctx || !review) return;
  state.review = review;
  state.head = review.head_version || state.head;
  if (review.can_comment) {
    const threads = await read('/report/threads');
    if (!ctx) return;
    state.threads = Array.isArray(threads) ? threads : [];
  } else {
    state.threads = [];
  }
  placeThreads();
  paintBar();
  if (panelTab === 'history' && panel() && !panel().classList.contains('hidden')) loadVersions();
  else paintPanel();
}

// attach: called by app.js after the report body (and its citations) rendered.
// c: {apiBase, authedFetch, writeHeaders, showHint, confirm, showVersion,
// bodyEl, openNode}; info: {version, head, viewing}.
export async function attach(c, info) {
  detach();
  ctx = c;
  state = { review: null, threads: [], versions: null, version: info.version, head: info.head || info.version, viewing: !!info.viewing };
  const body = ctx.bodyEl();
  if (body) {
    on(body, 'mouseup', onSelectionEnd);
    on(body, 'keyup', (e) => { if (e.shiftKey) onSelectionEnd(); });
    on(body, 'click', (e) => {
      const mark = e.target.closest && e.target.closest('mark.rr-hl');
      if (mark && !e.target.closest('a')) {
        focusThreadId = mark.dataset.thread;
        threadFilter = state.threads.find((t) => String(t.id) === focusThreadId)?.status === 'resolved' ? 'all' : threadFilter;
        openPanel('comments');
        const card = panel() && panel().querySelector(`.rr-thread[data-thread="${focusThreadId}"]`);
        if (card) card.scrollIntoView({ block: 'nearest' });
      }
    });
  }
  on(document, 'mousedown', (e) => {
    if (floatBtn && !floatBtn.contains(e.target)) hideFloat();
  });
  on(document, 'keydown', (e) => { if (e.key === 'Escape') { hideFloat(); hideComposer(); } });
  const p = panel();
  if (p) {
    on(p, 'click', (e) => {
      const a = e.target.closest && e.target.closest('a.rr-node');
      if (a) { e.preventDefault(); ctx.openNode(a.dataset.nodeId); }
    });
  }
  paintBar();
  await refresh();
}

export function detach() {
  for (const off of listeners) off();
  listeners = [];
  hideFloat();
  hideComposer();
  clearTimeout(refreshTimer);
  const b = bar();
  if (b) { b.innerHTML = ''; b.classList.add('hidden'); }
  if (!ctx || (state && !state.viewing)) {
    // Leave the panel open across re-renders of the same report; app.js
    // closes it when the reader closes (closePanel via detach(true)).
  }
  ctx = null;
  state = null;
  model = null;
}

export function close() {
  closePanel();
  detach();
}

// onFrame: a live frame on the graph's stream. `review` (a thread or a
// version changed) and `inbox` (a job moved) both re-read the summary.
export function onFrame(payload) {
  if (!ctx || !payload) return;
  if (payload.kind !== 'review' && payload.kind !== 'inbox') return;
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(refresh, 300);
}
