// The report's review cycle, pure part (Multitap #13993). DOM-free so vitest
// imports exactly what the browser runs (tests/reader-review.test.js); the
// screen side is public/review.js. index.html hangs this on window.ReaderReview.
//
// A comment is anchored three ways (#13993, build notes of 2026-11-30): the
// quoted text with up to 32 characters on each side (cut at the paragraph
// edge), the heading path of its section, and the graph nodes cited there.
// Positions are counted in the reader's TEXT MODEL: the rendered report's
// text, citation superscripts left out (their numbers change between
// versions), runs of white space collapsed to one space, and a newline
// between blocks (paragraphs, list items, headings, table cells).
//
// Re-finding a passage in a later version follows Hypothesis's anchoring
// (position, then exact text, then a fuzzy match) with two changes measured
// on Multitap's own report rewrites: search the comment's own section first,
// and a floor under the fuzzy match — attach if the score is at least 0.65
// or the quote is at least 85% the same; offer it as "may now read" from
// 0.45; otherwise the comment is outdated, never dropped.

export const TEXT_MODEL = 'reader-dom/1';
export const CONTEXT_CHARS = 32;
export const MAX_QUOTE = 2000;
export const ATTACH_SCORE = 0.65;
export const ATTACH_QUOTE = 0.85;
export const SUGGEST_SCORE = 0.45;
const FUZZY_MIN = 20;
const FUZZY_MAX_PATTERN = 400;
const FUZZY_MAX_REGION = 120000;

// ---- the text model -------------------------------------------------------------

// buildTextModel: segments [{text, node, block}] in document order (node is
// any handle the caller uses to map back; block identifies the enclosing
// block element). Returns {text, nodeIdx, rawOff, nodes}: text[i] came from
// nodes[nodeIdx[i]] at character rawOff[i]; -1 marks an inserted separator.
export function buildTextModel(segments) {
  const out = [];
  const nodeIdx = [];
  const rawOff = [];
  const nodes = [];
  let lastBlock;
  let lastWasSpace = true;
  for (const seg of segments) {
    const s = seg.text || '';
    if (!s) continue;
    if (lastBlock !== undefined && seg.block !== lastBlock) {
      // A block boundary: one newline, replacing a trailing space.
      if (out.length && out[out.length - 1] === ' ') { out.pop(); nodeIdx.pop(); rawOff.pop(); }
      if (out.length && out[out.length - 1] !== '\n') { out.push('\n'); nodeIdx.push(-1); rawOff.push(-1); }
      lastWasSpace = true;
    }
    lastBlock = seg.block;
    const ni = nodes.length;
    nodes.push(seg.node);
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      if (/\s/.test(ch)) {
        if (lastWasSpace) continue;
        out.push(' '); nodeIdx.push(ni); rawOff.push(i);
        lastWasSpace = true;
      } else {
        out.push(ch); nodeIdx.push(ni); rawOff.push(i);
        lastWasSpace = false;
      }
    }
  }
  return { text: out.join(''), nodeIdx, rawOff, nodes };
}

export function normalizeQuote(s) {
  return String(s || '').replace(/\s+/g, ' ').trim();
}

// ---- sections -------------------------------------------------------------------

// sectionsFrom: headings [{level, text, start}] (start = offset in the text
// model, levels 2–4) → sections [{path, start, end}] covering the text.
export function sectionsFrom(headings, textLength) {
  const out = [];
  const stack = [];
  const sorted = [...headings].sort((a, b) => a.start - b.start);
  let prevStart = 0;
  let prevPath = [];
  for (const h of sorted) {
    if (h.start > prevStart || out.length === 0) {
      out.push({ path: prevPath, start: prevStart, end: h.start });
    }
    while (stack.length && stack[stack.length - 1].level >= h.level) stack.pop();
    stack.push({ level: h.level, text: normalizeQuote(h.text) });
    prevPath = stack.map((x) => x.text);
    prevStart = h.start;
  }
  out.push({ path: prevPath, start: prevStart, end: textLength });
  return out.filter((s) => s.end > s.start || s.path.length);
}

export function sectionAt(sections, pos) {
  for (const s of sections) if (pos >= s.start && pos < s.end) return s;
  return sections.length ? sections[sections.length - 1] : { path: [], start: 0, end: 0 };
}

function samePath(a, b) {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

// sectionRange: where a stored heading path is in this version. A full match
// wins; else a unique match on the last heading (a parent renamed).
export function sectionRange(sections, path) {
  if (!path || !path.length) return null;
  const full = sections.filter((s) => samePath(s.path, path));
  if (full.length) return { start: full[0].start, end: full[full.length - 1].end };
  const last = path[path.length - 1];
  const tail = sections.filter((s) => s.path.length && s.path[s.path.length - 1] === last);
  if (tail.length === 1) return { start: tail[0].start, end: tail[0].end };
  return null;
}

// ---- making an anchor ------------------------------------------------------------

function contextBefore(text, start) {
  let from = Math.max(0, start - CONTEXT_CHARS);
  const nl = text.lastIndexOf('\n', start - 1);
  if (nl >= from) from = nl + 1;
  return text.slice(from, start);
}

function contextAfter(text, end) {
  let to = Math.min(text.length, end + CONTEXT_CHARS);
  const nl = text.indexOf('\n', end);
  if (nl !== -1 && nl < to) to = nl;
  return text.slice(end, to);
}

// makeAnchor: the selection [start, end) of the text model → the anchor the
// server stores. Trims white space at the edges. null when nothing is left.
export function makeAnchor(text, start, end, sections, nodeIds = [], nodesFrom = 'none') {
  while (start < end && /\s/.test(text[start])) start++;
  while (end > start && /\s/.test(text[end - 1])) end--;
  if (end <= start) return null;
  if (end - start > MAX_QUOTE) end = start + MAX_QUOTE;
  const sec = sectionAt(sections, start);
  return {
    text_model: TEXT_MODEL,
    quote: { exact: text.slice(start, end), prefix: contextBefore(text, start), suffix: contextAfter(text, end) },
    position: { start, end, length: text.length },
    section: { path: sec.path },
    nodes: { ids: [...new Set(nodeIds.map(Number).filter(Number.isFinite))], from: nodesFrom },
  };
}

// ---- matching -------------------------------------------------------------------

export function levenshtein(a, b) {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  let prev = new Array(b.length + 1);
  let cur = new Array(b.length + 1);
  for (let j = 0; j <= b.length; j++) prev[j] = j;
  for (let i = 1; i <= a.length; i++) {
    cur[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
    }
    [prev, cur] = [cur, prev];
  }
  return prev[b.length];
}

function similarity(a, b) {
  if (!a && !b) return 1;
  const n = Math.max(a.length, b.length);
  return n ? 1 - levenshtein(a, b) / n : 1;
}

// approxSearch: the best approximate occurrence of pattern in text[from, to)
// with at most maxErr edits (Sellers' algorithm for the end, a reversed pass
// for the start). Returns {start, end, errors} or null.
export function approxSearch(text, pattern, maxErr, from = 0, to = text.length) {
  const m = pattern.length;
  if (!m || to <= from) return null;
  let prev = new Int32Array(m + 1);
  let cur = new Int32Array(m + 1);
  for (let i = 0; i <= m; i++) prev[i] = i;
  let best = maxErr + 1;
  let bestEnd = -1;
  for (let j = from; j < to; j++) {
    cur[0] = 0;
    const c = text[j];
    for (let i = 1; i <= m; i++) {
      const cost = pattern[i - 1] === c ? 0 : 1;
      let v = prev[i - 1] + cost;
      if (prev[i] + 1 < v) v = prev[i] + 1;
      if (cur[i - 1] + 1 < v) v = cur[i - 1] + 1;
      cur[i] = v;
    }
    if (cur[m] < best) { best = cur[m]; bestEnd = j + 1; }
    [prev, cur] = [cur, prev];
  }
  if (bestEnd < 0) return null;
  // The start: the shortest-distance alignment of the whole pattern ending at bestEnd.
  const segFrom = Math.max(from, bestEnd - m - best);
  const seg = text.slice(segFrom, bestEnd);
  const rp = [...pattern].reverse();
  const rs = [...seg].reverse();
  let p2 = new Int32Array(rs.length + 1);
  let c2 = new Int32Array(rs.length + 1);
  for (let k = 0; k <= rs.length; k++) p2[k] = k;
  for (let i = 1; i <= rp.length; i++) {
    c2[0] = i;
    for (let k = 1; k <= rs.length; k++) {
      const cost = rp[i - 1] === rs[k - 1] ? 0 : 1;
      c2[k] = Math.min(p2[k] + 1, c2[k - 1] + 1, p2[k - 1] + cost);
    }
    [p2, c2] = [c2, p2];
  }
  let bestK = rs.length;
  for (let k = 0; k <= rs.length; k++) if (p2[k] < p2[bestK] || (p2[k] === p2[bestK] && Math.abs(k - m) < Math.abs(bestK - m))) bestK = k;
  return { start: bestEnd - bestK, end: bestEnd, errors: p2[bestK] };
}

function scoreAt(text, anchor, start, end, quoteScore, hint) {
  const q = anchor.quote || {};
  const pre = q.prefix || '';
  const suf = q.suffix || '';
  const p = pre ? similarity(pre, text.slice(Math.max(0, start - pre.length), start)) : 1;
  const s = suf ? similarity(suf, text.slice(end, end + suf.length)) : 1;
  const pos = hint == null ? 1 : 1 - Math.min(1, Math.abs(start - hint) / Math.max(1, text.length));
  return (50 * quoteScore + 20 * p + 20 * s + 2 * pos) / 92;
}

function occurrences(text, exact, from = 0, to = text.length) {
  const out = [];
  let i = text.indexOf(exact, from);
  while (i !== -1 && i + exact.length <= to) {
    out.push(i);
    i = text.indexOf(exact, i + 1);
  }
  return out;
}

// locateAnchor: where a stored anchor sits in this version's text model.
// → {state, start, end, score, method}; state ∈ attached | changed (fuzzy,
// the text moved under the comment) | suggested (below the floor; start/end
// say where it may now read) | outdated (no start/end).
export function locateAnchor(text, sections, anchor) {
  const exact = anchor && anchor.quote ? anchor.quote.exact || '' : '';
  if (!exact) return { state: 'general' };
  const pos = anchor.position || {};
  const hint = Number.isFinite(pos.start)
    ? Math.round(pos.start * (pos.length ? text.length / pos.length : 1))
    : null;
  // 1. Same place, same words.
  if (Number.isFinite(pos.start) && text.slice(pos.start, pos.start + exact.length) === exact) {
    return { state: 'attached', start: pos.start, end: pos.start + exact.length, score: 1, method: 'position' };
  }
  const own = sectionRange(sections, anchor.section && anchor.section.path);
  // 2. The exact words: own section first, then anywhere.
  const pick = (list) => {
    if (list.length === 1) return list[0];
    let best = null;
    let bestScore = -1;
    for (const i of list) {
      const sc = scoreAt(text, anchor, i, i + exact.length, 1, hint);
      if (sc > bestScore) { bestScore = sc; best = i; }
    }
    return best;
  };
  if (own) {
    const inOwn = occurrences(text, exact, own.start, own.end);
    if (inOwn.length) {
      const i = pick(inOwn);
      return { state: 'attached', start: i, end: i + exact.length, score: 1, method: 'exact' };
    }
  }
  const all = occurrences(text, exact);
  if (all.length) {
    const i = pick(all);
    return { state: 'attached', start: i, end: i + exact.length, score: 1, method: 'exact', moved: !!own };
  }
  // 3. Fuzzy: long enough quotes only, in the own section (or a short report).
  if (exact.length < FUZZY_MIN) return { state: 'outdated' };
  let region = own;
  if (!region && text.length <= FUZZY_MAX_REGION) region = { start: 0, end: text.length };
  if (!region || region.end - region.start > FUZZY_MAX_REGION) return { state: 'outdated' };
  const pattern = exact.length > FUZZY_MAX_PATTERN ? exact.slice(0, FUZZY_MAX_PATTERN) : exact;
  const maxErr = Math.min(256, Math.floor(pattern.length / 2));
  const hit = approxSearch(text, pattern, maxErr, region.start, region.end);
  if (!hit) return { state: 'outdated' };
  let end = hit.end;
  if (pattern.length < exact.length) end = Math.min(region.end, hit.start + exact.length);
  const q = 1 - hit.errors / pattern.length;
  const score = scoreAt(text, anchor, hit.start, end, q, hint);
  if (score >= ATTACH_SCORE || q >= ATTACH_QUOTE) {
    return { state: 'changed', start: hit.start, end, score, quote: q, method: 'fuzzy' };
  }
  if (score >= SUGGEST_SCORE) {
    return { state: 'suggested', start: hit.start, end, score, quote: q, method: 'fuzzy' };
  }
  return { state: 'outdated', score };
}

// ---- the buttons ---------------------------------------------------------------

function jobActive(job) {
  return !!job && ['proposed', 'approved', 'running'].includes(job.status);
}

// buttonStates: what the bar shows for a review summary (GET /report/review).
export function buttonStates(review) {
  const r = review || {};
  const owner = !!r.is_owner;
  const awaiting = Number(r.awaiting_response) || 0;
  const pending = Number(r.pending_update) || 0;
  const responding = jobActive(r.respond_job);
  const updating = jobActive(r.update_job);
  return {
    comments: { visible: !!r.can_comment, label: `Comments${r.open ? ` · ${r.open} open` : ''}` },
    // The history follows the comments' rule: edit rights only (the server
    // refuses /report/versions to view-only and anonymous readers).
    history: { visible: !!r.can_comment },
    respond: {
      visible: owner,
      enabled: owner && awaiting > 0 && !responding,
      busy: responding,
      label: responding ? 'Responding…' : `Respond${awaiting ? ` (${awaiting})` : ''}`,
      title: responding
        ? 'A Claude Code session is answering the open threads'
        : awaiting
          ? `A fresh Claude Code session answers ${awaiting} open thread${awaiting === 1 ? '' : 's'} inside the thread; the report is not changed`
          : 'No open thread is waiting for a response',
    },
    update: {
      visible: owner,
      enabled: owner && pending > 0 && !updating,
      busy: updating,
      label: updating ? 'Updating…' : `Update report${pending ? ` (${pending})` : ''}`,
      title: updating
        ? 'A Claude Code session is updating the report from the resolved threads'
        : pending
          ? `A fresh Claude Code session rewrites only what ${pending} resolved thread${pending === 1 ? '' : 's'} concern${pending === 1 ? 's' : ''}, as a new version`
          : 'No resolved thread has anything an earlier update did not use',
    },
  };
}

// ---- words ----------------------------------------------------------------------

const REASONS = {
  import: 'Recorded',
  save: 'Saved',
  generate: 'Regenerated',
  update: 'Updated from review',
  restore: 'Restored',
};

export function reasonWords(v) {
  if (!v) return '';
  if (v.reason === 'restore' && v.restored_from) return `Restored from version ${v.restored_from}`;
  return REASONS[v.reason] || String(v.reason || '');
}

// ---- a comment's text ------------------------------------------------------------

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function inline(s) {
  let t = escapeHtml(s);
  const codes = [];
  t = t.replace(/`([^`]+)`/g, (_, c) => { codes.push(c); return `\u0000${codes.length - 1}\u0000`; });
  t = t.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, label, url) => `<a href="${url}" target="_blank" rel="noopener">${label}</a>`);
  t = t.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  t = t.replace(/(^|[^*\w])\*([^*\n]+)\*(?=[^*\w]|$)/g, '$1<em>$2</em>');
  t = t.replace(/(^|[\s(])#(\d{1,9})\b/g, '$1<a class="rr-node" data-node-id="$2" href="#">#$2</a>');
  t = t.replace(/\u0000(\d+)\u0000/g, (_, i) => `<code>${codes[Number(i)]}</code>`);
  return t;
}

// commentHtml: a comment's markdown as safe HTML — paragraphs, bullet and
// numbered lists, bold, italic, code, http(s) links, and #<node id> links.
// Everything else is text: the input is escaped before any markup is added.
export function commentHtml(md) {
  const blocks = String(md || '').replace(/\r\n?/g, '\n').split(/\n{2,}/);
  const out = [];
  for (const b of blocks) {
    const lines = b.split('\n').filter((l) => l.trim() !== '');
    if (!lines.length) continue;
    if (lines.every((l) => /^\s*[-*]\s+/.test(l))) {
      out.push('<ul>' + lines.map((l) => `<li>${inline(l.replace(/^\s*[-*]\s+/, ''))}</li>`).join('') + '</ul>');
    } else if (lines.every((l) => /^\s*\d+[.)]\s+/.test(l))) {
      out.push('<ol>' + lines.map((l) => `<li>${inline(l.replace(/^\s*\d+[.)]\s+/, ''))}</li>`).join('') + '</ol>');
    } else {
      out.push('<p>' + lines.map(inline).join('<br>') + '</p>');
    }
  }
  return out.join('');
}
