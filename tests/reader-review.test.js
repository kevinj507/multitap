// The report review cycle's pure part (Multitap #13993): the text model the
// reader anchors comments in, making an anchor, re-finding it in a later
// version, the two buttons' states, and the safe rendering of a comment.
import {
  buildTextModel, sectionsFrom, sectionRange, makeAnchor, locateAnchor,
  approxSearch, levenshtein, buttonStates, commentHtml, reasonWords, CONTEXT_CHARS,
} from '../public/reader-review.js';

function model(blocks) {
  // blocks: [[blockId, text], …] → segments with one node per block
  return buildTextModel(blocks.map(([block, text], i) => ({ text, node: i, block })));
}

describe('buildTextModel', () => {
  it('collapses white space, separates blocks with one newline, and maps back', () => {
    const m = model([[1, 'Hello   world\n again'], [2, '  Next  para '], [3, 'Last']]);
    expect(m.text).toBe('Hello world again\nNext para\nLast');
    const i = m.text.indexOf('again');
    expect(m.nodes[m.nodeIdx[i]]).toBe(0);
    expect(m.rawOff[i]).toBe('Hello   world\n '.length);
    expect(m.nodeIdx[m.text.indexOf('\n')]).toBe(-1);
  });
  it('keeps text from two nodes of one block joined (a citation left out between them)', () => {
    const m = buildTextModel([{ text: 'held', node: 'a', block: 1 }, { text: ' by people', node: 'b', block: 1 }]);
    expect(m.text).toBe('held by people');
  });
});

describe('sections', () => {
  const text = 'intro\nPart A\nalpha text\nSub\nsub text\nPart B\nbeta text';
  const headings = [
    { level: 2, text: 'Part A', start: text.indexOf('Part A') },
    { level: 3, text: 'Sub', start: text.indexOf('Sub\n') },
    { level: 2, text: 'Part B', start: text.indexOf('Part B') },
  ];
  const sections = sectionsFrom(headings, text.length);
  it('gives every heading its path', () => {
    expect(sections.map((s) => s.path.join(' › '))).toEqual(['', 'Part A', 'Part A › Sub', 'Part B']);
  });
  it('finds a section by full path, or by a unique last heading', () => {
    expect(sectionRange(sections, ['Part A', 'Sub']).start).toBe(text.indexOf('Sub\n'));
    expect(sectionRange(sections, ['Renamed', 'Sub']).start).toBe(text.indexOf('Sub\n'));
    expect(sectionRange(sections, ['Nowhere'])).toBe(null);
  });
});

describe('makeAnchor', () => {
  const text = 'A first paragraph that goes on for a while.\nThe quoted words sit here, in the middle of the second paragraph.';
  const sections = [{ path: ['One'], start: 0, end: text.length }];
  it('stores the quote, context cut at the paragraph edge, the section and the nodes', () => {
    const s = text.indexOf('quoted words');
    const a = makeAnchor(text, s - 1, s + 'quoted words'.length + 1, sections, ['13555', 7, 7], 'selection');
    expect(a.quote.exact).toBe('quoted words');
    expect(a.quote.prefix).toBe('The ');
    expect(a.quote.suffix.length).toBeLessThanOrEqual(CONTEXT_CHARS);
    expect(a.quote.suffix.startsWith(' sit here')).toBe(true);
    expect(a.section.path).toEqual(['One']);
    expect(a.nodes).toEqual({ ids: [13555, 7], from: 'selection' });
  });
  it('refuses an empty selection', () => {
    expect(makeAnchor(text, 5, 5, sections)).toBe(null);
    expect(makeAnchor('a   b', 1, 4, sections)).toBe(null);
  });
});

describe('locateAnchor', () => {
  const v1 = 'Intro line.\nSection one\nTwo people made 93% of the lab\'s 905 judgments, which were stored apart.\nSection two\nWhat did not work.\nSection three\nWhat did not work.';
  const heads = (t) => ['Section one', 'Section two', 'Section three'].map((h) => ({ level: 3, text: h, start: t.indexOf(h + '\n') }));
  const s1 = sectionsFrom(heads(v1), v1.length);
  const anchorOf = (text, sections, exact, nth = 0) => {
    let i = -1;
    for (let k = 0; k <= nth; k++) i = text.indexOf(exact, i + 1);
    return makeAnchor(text, i, i + exact.length, sections);
  };

  it('attaches in place when nothing moved', () => {
    const a = anchorOf(v1, s1, "93% of the lab's 905 judgments");
    expect(locateAnchor(v1, s1, a)).toMatchObject({ state: 'attached', method: 'position' });
  });

  it('follows the words when text before them changed', () => {
    const a = anchorOf(v1, s1, "93% of the lab's 905 judgments");
    const v2 = 'A much longer introduction now opens the report.\n' + v1;
    const s2 = sectionsFrom(heads(v2), v2.length);
    const r = locateAnchor(v2, s2, a);
    expect(r.state).toBe('attached');
    expect(v2.slice(r.start, r.end)).toBe("93% of the lab's 905 judgments");
  });

  it('tells a repeated line apart by its section', () => {
    const a = anchorOf(v1, s1, 'What did not work.', 1); // the one in Section three
    const v2 = v1.replace('Intro line.', 'Intro line, longer now.');
    const s2 = sectionsFrom(heads(v2), v2.length);
    const r = locateAnchor(v2, s2, a);
    expect(r.start).toBe(v2.lastIndexOf('What did not work.'));
  });

  it('stays attached, marked changed, when the passage was corrected under the comment', () => {
    const a = anchorOf(v1, s1, "Two people made 93% of the lab's 905 judgments");
    const v2 = v1.replace("Two people made 93% of the lab's 905 judgments", "Two people made 91% of the lab's 905 judgments");
    const s2 = sectionsFrom(heads(v2), v2.length);
    const r = locateAnchor(v2, s2, a);
    expect(r.state).toBe('changed');
    expect(v2.slice(r.start, r.end)).toContain('91%');
  });

  it('marks a comment outdated when its passage is gone, and never guesses a short quote', () => {
    const a = anchorOf(v1, s1, "Two people made 93% of the lab's 905 judgments");
    const v2 = v1.replace("Two people made 93% of the lab's 905 judgments, which were stored apart.", 'An entirely different sentence about something else.');
    const s2 = sectionsFrom(heads(v2), v2.length);
    expect(['outdated', 'suggested']).toContain(locateAnchor(v2, s2, a).state);
    const short = anchorOf(v1, s1, '905');
    const v3 = v1.replace('905', '906');
    expect(locateAnchor(v3, sectionsFrom(heads(v3), v3.length), short).state).toBe('outdated');
  });

  it('treats an anchor without a quote as a comment on the whole report', () => {
    expect(locateAnchor(v1, s1, null).state).toBe('general');
  });
});

describe('approxSearch', () => {
  it('finds the closest occurrence and its bounds', () => {
    const text = 'xxxx the quick brown fox jumps xxxx';
    const r = approxSearch(text, 'the quick brwn fox', 5);
    expect(text.slice(r.start, r.end)).toBe('the quick brown fox');
    expect(r.errors).toBe(1);
  });
  it('agrees with plain edit distance', () => {
    expect(levenshtein('kitten', 'sitting')).toBe(3);
  });
});

describe('buttonStates', () => {
  it('shows the buttons only to the owner, enabled when there is work and nothing running', () => {
    expect(buttonStates({ can_comment: true, is_owner: false, awaiting_response: 2 }).respond.visible).toBe(false);
    const b = buttonStates({ can_comment: true, is_owner: true, open: 3, awaiting_response: 2, pending_update: 0 });
    expect(b.respond).toMatchObject({ visible: true, enabled: true, label: 'Respond (2)' });
    expect(b.update).toMatchObject({ visible: true, enabled: false, label: 'Update report' });
    expect(b.comments.label).toBe('Comments · 3 open');
    const busy = buttonStates({ is_owner: true, awaiting_response: 2, respond_job: { status: 'running' } });
    expect(busy.respond).toMatchObject({ enabled: false, busy: true, label: 'Responding…' });
  });

  it('shows History only to people with edit rights, like Comments', () => {
    expect(buttonStates({ can_comment: true, is_owner: false }).history.visible).toBe(true);
    expect(buttonStates({ can_comment: false, is_owner: false }).history.visible).toBe(false);
    expect(buttonStates({}).history.visible).toBe(false);
    expect(buttonStates(null).history.visible).toBe(false);
  });
});

describe('commentHtml', () => {
  it('escapes everything, then adds a few safe marks', () => {
    const html = commentHtml('**Bold** and <script>x</script> see #13555\n\n- one\n- two\n\n[link](https://example.org) [bad](javascript:alert(1))');
    expect(html).toContain('<strong>Bold</strong>');
    expect(html).toContain('&lt;script&gt;');
    expect(html).not.toContain('<script>');
    expect(html).toContain('data-node-id="13555"');
    expect(html).toContain('<ul><li>one</li><li>two</li></ul>');
    expect(html).toContain('<a href="https://example.org"');
    expect(html).not.toContain('href="javascript');
  });
});

describe('reasonWords', () => {
  it('says what made a version', () => {
    expect(reasonWords({ reason: 'update' })).toBe('Updated from review');
    expect(reasonWords({ reason: 'restore', restored_from: 3 })).toBe('Restored from version 3');
  });
});
