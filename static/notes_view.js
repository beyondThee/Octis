/*
 * notes_view.js
 * =============
 * Turns the AI's notes (plain text with markdown-style marks such as
 * "## Heading", "- bullet" and "**bold**") into a readable study page:
 * real headings, bold key terms, foldable sections and a "Jump to" menu.
 *
 * The raw text is never changed. Only how it is shown.
 * Everything is HTML-escaped first, so notes can never inject markup.
 */
(function () {
  'use strict';

  function escapeHtml(s) {
    return s.replace(/&/g, '&amp;').replace(/</g, '&lt;')
            .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  // Bold, italic and `code` inside one line. Input is already escaped.
  function inline(s) {
    return s
      .replace(/`([^`]+)`/g, '<code>$1</code>')
      .replace(/\*\*([^*]+?)\*\*/g, '<strong>$1</strong>')
      .replace(/__([^_]+?)__/g, '<strong>$1</strong>')
      .replace(/(^|[\s(])\*([^*\s][^*]*?)\*(?=[\s).,;:!?]|$)/g, '$1<em>$2</em>');
  }

  // Works out if a line is a heading, and how deep (1 = biggest).
  function headingOf(line) {
    let m = line.match(/^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/);
    if (m) return { level: m[1].length, text: m[2] };
    // A line that is only bold text, e.g. "**Cell Respiration**"
    m = line.match(/^\s*\*\*([^*]{2,80})\*\*:?\s*$/);
    if (m) return { level: 3, text: m[1] };
    // A short ALL CAPS line, e.g. "KEY TERMS:"
    const t = line.trim();
    if (t.length >= 3 && t.length <= 60 && /[A-Z]/.test(t)
        && t === t.toUpperCase() && !/^[-*•\d]/.test(t)) {
      return { level: 3, text: t.replace(/:$/, '') };
    }
    return null;
  }

  // A picture line: ![caption](images/<name>). Only pictures saved in the
  // lecture's own images folder (see notes_edit.py), never outside links.
  const IMG_RE = /^\s*!\[([^\]\n]*)\]\(images\/([a-f0-9]{32}\.(?:png|jpg|gif|webp))\)\s*$/;

  // Where the app serves a lecture's picture from
  function imageUrl(name, folder) {
    if (folder == null) folder = (window._currentResultsEntry || {}).folder || '';
    return '/api/notes/image?folder=' + encodeURIComponent(folder) + '&name=' + encodeURIComponent(name);
  }

  // Splits text into blocks: headings, lists, paragraphs.
  function parse(text) {
    const lines = text.replace(/\r\n?/g, '\n').split('\n');
    const blocks = [];
    let para = [];
    let list = null;

    function flushPara() {
      if (para.length) blocks.push({ type: 'p', text: para.join(' ') });
      para = [];
    }
    function flushList() {
      if (list) blocks.push(list);
      list = null;
    }

    for (const raw of lines) {
      const line = raw.replace(/\t/g, '    ');
      if (!line.trim()) { flushPara(); flushList(); continue; }
      if (/^\s*([-*_])\s*\1\s*\1[\s\1]*$/.test(line)) {      // --- divider
        flushPara(); flushList(); continue;
      }

      const im = line.match(IMG_RE);
      if (im) { flushPara(); flushList(); blocks.push({ type: 'img', alt: im[1], name: im[2], text: '' }); continue; }

      const h = headingOf(line);
      if (h) { flushPara(); flushList(); blocks.push({ type: 'h', ...h }); continue; }

      const b = line.match(/^(\s*)([-*•+]|\d+[.)])\s+(.*)$/);
      if (b) {
        flushPara();
        const ordered = /\d/.test(b[2]);
        const depth = Math.min(3, Math.floor(b[1].length / 2));
        if (!list) list = { type: 'list', items: [] };
        list.items.push({ depth, ordered, text: b[3] });
        continue;
      }

      // A plain line right under a bullet continues that bullet
      if (list && /^\s{2,}/.test(line)) {
        list.items[list.items.length - 1].text += ' ' + line.trim();
        continue;
      }
      flushList();
      para.push(line.trim());
    }
    flushPara(); flushList();
    return blocks;
  }

  function listHtml(items) {
    // Builds nested <ul>/<ol> from items that carry a depth
    let html = '';
    const stack = [];
    for (const it of items) {
      while (stack.length > it.depth + 1) html += '</li></' + stack.pop() + '>';
      if (stack.length === it.depth + 1) {
        html += '</li>';
      }
      while (stack.length < it.depth + 1) {
        const tag = it.ordered ? 'ol' : 'ul';
        html += '<' + tag + '>';
        stack.push(tag);
      }
      html += '<li>' + inline(escapeHtml(it.text));
    }
    while (stack.length) html += '</li></' + stack.pop() + '>';
    return html;
  }

  let imgFolder = null;     // set while rendering (opts.folder)
  function blockHtml(b) {
    if (b.type === 'img') {
      return '<figure class="nv-img"><img src="' + escapeHtml(imageUrl(b.name, imgFolder))
        + '" alt="' + escapeHtml(b.alt || 'picture') + '" data-name="' + b.name + '" title="Click to see it bigger"></figure>';
    }
    if (b.type === 'p') return '<p>' + inline(escapeHtml(b.text)) + '</p>';
    if (b.type === 'list') return listHtml(b.items);
    if (b.type === 'h') {
      const tag = b.level <= 2 ? 'h4' : 'h5';
      return '<' + tag + ' class="nv-sub">' + inline(escapeHtml(b.text)) + '</' + tag + '>';
    }
    return '';
  }

  // Inside a section, the study guide parts get their own look:
  // "Know this cold" becomes a highlighted box, and a "Practice question"
  // shows the question with the answer hidden until clicked.
  const KNOW_RE = /^(know this cold|must know|key points?)$/i;
  const QUIZ_RE = /^(practice|exam|test yourself|check yourself)( question)?s?$/i;

  function qaHtml(text) {
    const m = text.match(/^Q[:.]\s*([\s\S]+?)\s+A[:.]\s*([\s\S]+)$/);
    if (!m) return null;
    return '<div class="nv-quiz"><div class="nv-quiz-label">Practice question</div>'
      + '<div class="nv-q">' + inline(escapeHtml(m[1])) + '</div>'
      + '<details class="nv-a"><summary><span class="nv-show">Show answer</span><span class="nv-hide">Hide answer</span></summary>'
      + '<div>' + inline(escapeHtml(m[2])) + '</div></details></div>';
  }

  function sectionBodyHtml(body) {
    let html = '';
    let mode = null;          // 'know' | 'quiz' | null
    let know = '';
    const closeKnow = () => {
      if (know) html += '<div class="nv-know"><div class="nv-know-label">Know this cold</div>' + know + '</div>';
      know = '';
    };
    for (const b of body) {
      if (b.type === 'h') {
        const t = plainText(b.text).replace(/[:.!]+$/, '').trim();
        if (KNOW_RE.test(t)) { closeKnow(); mode = 'know'; continue; }
        if (QUIZ_RE.test(t)) { closeKnow(); mode = 'quiz'; continue; }
        closeKnow(); mode = null;
        html += blockHtml(b);
        continue;
      }
      if (mode === 'know') { know += blockHtml(b); continue; }
      if (mode === 'quiz' && b.type === 'p') {
        const q = qaHtml(b.text);
        if (q) { html += q; continue; }
      }
      // A "Q: ... A: ..." anywhere else still gets a hidden answer
      if (b.type === 'p' && /^Q[:.]\s/.test(b.text)) {
        const q = qaHtml(b.text);
        if (q) { html += q; continue; }
      }
      html += blockHtml(b);
    }
    closeKnow();
    return html;
  }


  // ── Find a notes section in the transcript ─────────────────────
  // No AI: scores every few sentences of the transcript by how many of
  // the section's words they share (rare words count more, the heading
  // and bold key terms count most) and returns the best stretch.
  const STOP = new Set(('about above after again against because been before being below '
    + 'between both could does doing down during each from further have having here into '
    + 'itself just more most other over own same should some such than that their them then '
    + 'there these they this those through under until very were what when where which while '
    + 'will with would your yours also like know this cold practice question answer show '
    + 'really going right okay gonna kind sort thing things want').split(' '));

  function words(s) {
    return (s.toLowerCase().match(/[a-z][a-z0-9'-]{3,}/g) || [])
      .map(w => w.replace(/'s$/, '').replace(/(ies)$/, 'y').replace(/([^s])s$/, '$1'))
      .filter(w => !STOP.has(w));
  }

  function findInTranscript(section, transcript) {
    if (!transcript || !section) return null;
    const weights = new Map();
    const add = (text, w) => words(text).forEach(t => weights.set(t, Math.max(weights.get(t) || 0, w)));
    add(section.body, 1);
    (section.body.match(/\*\*([^*]+)\*\*/g) || []).forEach(b => add(b, 2));
    add(section.title, 3);
    if (!weights.size) return null;

    // Sentences with their character positions
    const sents = [];
    const re = /[^.!?\n]+[.!?]*\s*/g;
    let m;
    while ((m = re.exec(transcript))) {
      if (m[0].trim()) sents.push({ start: m.index, end: m.index + m[0].length, w: new Set(words(m[0])) });
      if (m[0].length === 0) re.lastIndex++;
    }
    if (!sents.length) return null;

    // Rare words count more (seen in fewer sentences)
    const df = new Map();
    sents.forEach(x => x.w.forEach(t => { if (weights.has(t)) df.set(t, (df.get(t) || 0) + 1); }));
    const idf = t => Math.log(1 + sents.length / (df.get(t) || 1));

    const WIN = 3;
    const scores = sents.map((_, i) => {
      const seen = new Set();
      for (let j = i; j < Math.min(sents.length, i + WIN); j++) sents[j].w.forEach(t => seen.add(t));
      let score = 0;
      seen.forEach(t => { if (weights.has(t)) score += weights.get(t) * idf(t); });
      return score;
    });
    const top = Math.max(...scores);
    if (!(top > 0)) return null;
    // Of the near-best stretches, take the first one, so the student
    // lands where the topic starts rather than in the middle of it
    const i = scores.findIndex(x => x >= top * 0.85);
    return { score: scores[i], start: sents[i].start,
             end: sents[Math.min(sents.length, i + WIN) - 1].end };
  }


  // ── Weak Spots on the notes ────────────────────────────────────
  // missed: texts of test questions / flashcards the student got wrong
  // or was unsure of. Each one is matched to the section it is about
  // (shared words, rare ones count more) and that section gets a
  // "Review this" tag, plus a dot on its Jump to chip.
  // opts.renderBox(box, list): fills a section's box (review.js uses this
  //   for the interactive review list); default is a plain read-only list.
  // opts.tagText(list): the tag beside the section title.
  function markWeakSpots(el, missed, opts) {
    opts = opts || {};
    if (el._nvEditing) return 0;          // the editor is open: leave it alone
    const secs = el._nvSections || [];
    el.querySelectorAll('.nv-weak, .nv-missed').forEach(x => x.remove());
    el.querySelectorAll('.nv-chip.is-weak').forEach(x => x.classList.remove('is-weak'));
    if (!missed || !missed.length) return 0;

    const secWords = secs.map(sec => {
      const m = new Map();
      words(sec.body).forEach(t => m.set(t, Math.max(m.get(t) || 0, 1)));
      (sec.body.match(/\*\*([^*]+)\*\*/g) || []).forEach(b => words(b).forEach(t => m.set(t, 2)));
      words(sec.title).forEach(t => m.set(t, 3));
      return m;
    });
    const df = new Map();
    secWords.forEach(m => m.forEach((_, t) => df.set(t, (df.get(t) || 0) + 1)));

    const lists = secs.map(() => []);
    const loose = [];                 // matched no section (or notes have none)
    missed.forEach(item => {
      if (typeof item === 'string') item = { q: item, a: '' };
      const ws = new Set(words(item.q + ' ' + (item.a || '')));
      let best = -1, bestScore = 0;
      secWords.forEach((m, i) => {
        let sc = 0;
        ws.forEach(t => { if (m.has(t)) sc += m.get(t) * Math.log(1 + secs.length / df.get(t)); });
        if (sc > bestScore) { bestScore = sc; best = i; }
      });
      if (best >= 0) lists[best].push(item); else loose.push(item);
    });

    const fill = (box, list) => {
      if (opts.renderBox) { opts.renderBox(box, list); return; }
      box.innerHTML = '<div class="nv-missed-label">You missed ' + (list.length === 1 ? 'this' : 'these') + '</div>'
        + '<ul>' + list.map(it =>
            '<li><div class="nv-missed-q">' + escapeHtml(stripMarks(it.q)) + '</div>'
            + (it.a ? '<div class="nv-missed-a"><span>Answer:</span> ' + escapeHtml(stripMarks(it.a)) + '</div>' : '')
            + '</li>').join('') + '</ul>';
    };
    const tagText = list => opts.tagText ? opts.tagText(list)
      : 'Review this \u00B7 ' + list.length + ' missed';

    let tagged = 0;
    lists.forEach((list, i) => {
      if (!list.length) return;
      tagged++;
      const sum = el.querySelector('details.nv-section[data-sec="' + i + '"] > summary');
      if (sum) {
        const tag = document.createElement('span');
        tag.className = 'nv-weak';
        tag.textContent = tagText(list);
        sum.querySelector('.nv-title').after(tag);
      }
      // The exact questions missed, at the top of the section.
      // Clicking the tag opens or closes this list.
      const body = el.querySelector('details.nv-section[data-sec="' + i + '"] > .nv-body');
      if (body) {
        const box = document.createElement('div');
        box.className = 'nv-missed';
        fill(box, list);
        const find = body.querySelector(':scope > .nv-find');
        if (find) find.after(box); else body.prepend(box);
        const tag = sum && sum.querySelector('.nv-weak');
        if (tag) {
          tag.title = 'Show what you missed';
          tag.addEventListener('click', e => {
            e.preventDefault();               // don't fold the section
            const sec = tag.closest('details');
            if (!sec.open) { sec.open = true; box.hidden = false; }
            else box.hidden = !box.hidden;
          });
        }
      }
      const chip = el.querySelector('.nv-chip[data-sec="' + i + '"]');
      if (chip) chip.classList.add('is-weak');
    });

    if (loose.length) {
      const box = document.createElement('div');
      box.className = 'nv-missed nv-missed-top';
      fill(box, loose);
      const bar = el.querySelector(':scope > .nv-toolbar');
      if (bar) bar.after(box); else el.prepend(box);
    }
    return tagged;
  }

  function stripMarks(s) { return String(s || '').replace(/\*\*|__|`/g, '').replace(/<[^>]+>/g, ''); }

  function plainText(s) {
    return s.replace(/\*\*|__|`/g, '').replace(/(^|\s)\*(\S)/g, '$1$2');
  }

  /*
   * renderNotes(text, el)
   * Fills el with the formatted notes. Returns the number of sections.
   */
  function renderNotes(text, el, opts) {
    opts = opts || {};
    imgFolder = opts.folder == null ? null : opts.folder;
    el.classList.add('notes-view');
    el.innerHTML = '';
    el._nvSections = [];
    // "Edit notes" button (opts.onEdit), above everything else
    const editBar = () => {
      if (!opts.onEdit) return;
      const bar = document.createElement('div');
      bar.className = 'nv-editbar';
      bar.innerHTML = '<button type="button" class="nv-edit-btn" title="Change, delete or add lines, and paste pictures">'
        + '\u270F\uFE0F Edit notes</button><span class="nv-edit-hint">Change lines, add your own, paste pictures</span>';
      bar.querySelector('button').addEventListener('click', () => opts.onEdit());
      el.prepend(bar);
    };
    const finish = n => { editBar(); wireImages(el); imgFolder = null; return n; };
    if (!text || !text.trim()) {
      el.textContent = 'No notes generated.';
      return finish(0);
    }

    let blocks = parse(text);

    // A single top "# Title" is the lecture name. The title bar already
    // shows that, so drop it here.
    const hs = blocks.filter(b => b.type === 'h');
    if (blocks[0] && blocks[0].type === 'h' && blocks[0].level === 1
        && hs.filter(b => b.level === 1).length === 1 && hs.length > 1) {
      blocks = blocks.slice(1);
    }

    // Sections start at the biggest heading level that is left
    const levels = blocks.filter(b => b.type === 'h').map(b => b.level);
    const top = levels.length ? Math.min(...levels) : null;

    const intro = [];
    const sections = [];
    for (const b of blocks) {
      if (b.type === 'h' && b.level === top) {
        sections.push({ title: b.text, body: [] });
      } else if (sections.length) {
        sections[sections.length - 1].body.push(b);
      } else {
        intro.push(b);
      }
    }

    // Too few headings to be worth a menu: show it as one page
    // opts.plain: no menu or folding (small previews)
    if (sections.length < 2 || opts.plain) {
      el.innerHTML = '<div class="nv-body nv-intro">' + sectionBodyHtml(blocks) + '</div>';
      return finish(sections.length);
    }

    let html = '<div class="nv-toolbar">'
      + '<div class="nv-jump"><span class="nv-jump-label">Jump to</span>'
      + sections.map((s, i) =>
          '<button type="button" class="nv-chip" data-sec="' + i + '">'
          + escapeHtml(plainText(s.title)) + '</button>').join('')
      + '</div>'
      + '<button type="button" class="nv-fold-all" data-open="1">Collapse all</button>'
      + '</div>';

    if (intro.length) html += '<div class="nv-body nv-intro">' + intro.map(blockHtml).join('') + '</div>';

    html += sections.map((s, i) =>
      '<details class="nv-section" open data-sec="' + i + '">'
      + '<summary><span class="nv-num">' + (i + 1) + '</span>'
      + '<span class="nv-title">' + inline(escapeHtml(s.title)) + '</span></summary>'
      + '<div class="nv-body">'
      + (opts.onFind ? '<button type="button" class="nv-find" data-sec="' + i + '" title="Show where this was said in the transcript">Find in transcript</button>' : '')
      + sectionBodyHtml(s.body) + '</div>'
      + '</details>').join('');

    el.innerHTML = html;

    el.querySelectorAll('.nv-chip').forEach(chip => {
      chip.addEventListener('click', () => {
        const sec = el.querySelector('details.nv-section[data-sec="' + chip.dataset.sec + '"]');
        if (!sec) return;
        sec.open = true;
        // Scroll inside the notes box, not the whole window
        const top = el.scrollTop + sec.getBoundingClientRect().top
                    - el.getBoundingClientRect().top - 8;
        el.scrollTo({ top, behavior: 'smooth' });
      });
    });

    // Raw text of each section, for "Find in transcript" and Weak Spots
    const rawOf = sec => ({
      title: sec.title,
      body: sec.body.map(b => b.text || (b.items || []).map(it => it.text).join(' ')).join(' '),
    });
    el._nvSections = sections.map(rawOf);
    el.querySelectorAll('.nv-find').forEach(btn => {
      btn.addEventListener('click', () => opts.onFind(rawOf(sections[+btn.dataset.sec])));
    });

    const foldBtn = el.querySelector('.nv-fold-all');
    foldBtn.addEventListener('click', () => {
      const open = foldBtn.dataset.open === '1';
      el.querySelectorAll('details.nv-section').forEach(d => { d.open = !open; });
      foldBtn.dataset.open = open ? '0' : '1';
      foldBtn.textContent = open ? 'Expand all' : 'Collapse all';
    });

    return finish(sections.length);
  }

  // Click a picture to see it full size; click again (or Esc) to close
  function wireImages(el) {
    if (window.qnDiagrams && qnDiagrams.decorate && el.closest && el.closest("#tab-notes")) setTimeout(() => qnDiagrams.decorate(el), 0);
    el.querySelectorAll('.nv-img img').forEach(img => {
      img.addEventListener('error', () => {
        const f = img.closest('.nv-img');
        if (f) { f.classList.add('is-missing'); f.textContent = 'Picture not found on this computer'; }
      });
      img.addEventListener('click', () => {
        const box = document.createElement('div');
        box.className = 'nv-lightbox';
        box.innerHTML = '<img alt="">';
        box.firstChild.src = img.src;
        const close = () => { box.remove(); document.removeEventListener('keydown', onKey); };
        const onKey = e => { if (e.key === 'Escape') close(); };
        box.addEventListener('click', close);
        document.addEventListener('keydown', onKey);
        document.body.appendChild(box);
      });
    });
  }

  window.renderNotes = renderNotes;
  window.findInTranscript = findInTranscript;
  window.markWeakSpots = markWeakSpots;
  window._notesParse = parse;   // for tests
  window.qnNotesImageUrl = imageUrl;
  window.qnNotesHeadingOf = headingOf;
})();
