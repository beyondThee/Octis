/*
 * diagrams.js
 * ===========
 * Label-the-diagram cards (see diagrams.py for how they are saved).
 *
 *   qnDiagrams.load()            fetch this lecture's cards (cached)
 *   qnDiagrams.edit(opts)        the box editor: drag boxes over labels,
 *                                type what each one is, or "Find labels"
 *   qnDiagrams.study(cards)      study screen: one cover at a time,
 *                                type or think the answer, Show, Got it / Missed
 *   qnDiagrams.renderDeck(el)    the "Diagram cards" list on the Flashcards tab
 *   qnDiagrams.testQuestions(n)  "Which part is highlighted?" questions for
 *                                the practice test (made here, no AI cost)
 *   qnDiagrams.figure(d)         the picture for one of those questions
 */
(function () {
  'use strict';

  const esc = s => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const folder = () => (window._currentResultsEntry || {}).folder || '';
  const fileUrl = (src, f) => '/api/lecture-file?folder=' + encodeURIComponent(f == null ? folder() : f)
    + '&path=' + encodeURIComponent(src);
  const toast = (m, err, ms) => { if (window.flashSaved) flashSaved(m, err, ms); else if (err) alert(m); };

  let cache = { folder: null, cards: [] };

  async function load(force) {
    const f = folder();
    if (!f) { cache = { folder: null, cards: [] }; return []; }
    if (!force && cache.folder === f) return cache.cards;
    try {
      const r = await fetch('/api/diagrams?folder=' + encodeURIComponent(f));
      const d = await r.json();
      cache = { folder: f, cards: (d.diagrams || []).filter(c => (c.boxes || []).length) };
      cache.all = d.diagrams || [];
    } catch (e) {
      cache = { folder: f, cards: [], all: [] };
    }
    return cache.cards;
  }
  function all() { return cache.all || cache.cards; }

  // ── Answer check: forgiving about case, spaces, small typos ──
  function norm(s) { return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim(); }
  function dist(a, b) {
    const m = a.length, n = b.length;
    if (!m || !n) return m + n;
    let prev = Array.from({ length: n + 1 }, (_, j) => j);
    for (let i = 1; i <= m; i++) {
      const cur = [i];
      for (let j = 1; j <= n; j++) {
        cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      }
      prev = cur;
    }
    return prev[n];
  }
  function isRight(answer, label) {
    const a = norm(answer), b = norm(label);
    if (!a || !b) return false;
    if (a === b) return true;
    const strip = s => s.replace(/\b(the|a|an)\b/g, '').replace(/\s+/g, ' ').trim();
    if (strip(a) === strip(b)) return true;
    return dist(strip(a), strip(b)) <= (b.length >= 12 ? 2 : b.length >= 6 ? 1 : 0);
  }

  // ── Modal shell ─────────────────────────────────────────────
  function modal(cls) {
    const m = document.createElement('div');
    m.className = 'dg-modal ' + (cls || '');
    m.innerHTML = '<div class="dg-card" role="dialog"></div>';
    document.body.appendChild(m);
    document.body.classList.add('dg-open');
    m._close = () => { m.remove(); if (!document.querySelector('.dg-modal')) document.body.classList.remove('dg-open'); };
    return m;
  }

  // ── Editor ──────────────────────────────────────────────────
  /*
   * opts: { src, title, slide, card (existing), boxes (suggested), onSaved(card) }
   */
  function edit(opts) {
    opts = opts || {};
    const card = opts.card || null;
    let boxes = JSON.parse(JSON.stringify((card && card.boxes) || opts.boxes || []));
    let sel = -1;
    let dirty = false;
    const m = modal('dg-edit');
    const c = m.firstChild;
    c.innerHTML =
        '<div class="dg-head">'
      +   '<input class="dg-title" maxlength="120" placeholder="Name this diagram">'
      +   '<button type="button" class="dg-x" title="Close">\u00D7</button>'
      + '</div>'
      + '<div class="dg-tip"><b>How it works:</b>'
      +   '<span><b>1.</b> Press <b>Find labels automatically</b>, or drag over a label on the picture to cover it.</span>'
      +   '<span><b>2.</b> Check each cover\u2019s name on the right.</span>'
      +   '<span><b>3.</b> Save. Each covered part becomes a flashcard.</span></div>'
      + '<div class="dg-body">'
      +   '<div class="dg-stage"><img alt="" draggable="false"><div class="dg-layer"></div></div>'
      +   '<div class="dg-side">'
      +     '<button type="button" class="dg-find">\uD83D\uDD0D Find labels automatically</button>'
      +     '<div class="dg-list"></div>'
      +   '</div>'
      + '</div>'
      + '<div class="dg-foot">'
      +   (card ? '<button type="button" class="dg-del">Delete these cards</button>' : '<span></span>')
      +   '<span class="dg-msg"></span>'
      +   '<button type="button" class="dg-cancel">Cancel</button>'
      +   '<button type="button" class="dg-save">Save cards</button>'
      + '</div>';
    const img = c.querySelector('img'), layer = c.querySelector('.dg-layer');
    // Start with the labels Quick Notes can find on its own
    if (opts.autoFind && !(card && card.boxes && card.boxes.length)) setTimeout(() => { const f = c.querySelector('.dg-find'); if (f && document.body.contains(f)) f.click(); }, 60);
    const list = c.querySelector('.dg-list'), msg = c.querySelector('.dg-msg');
    const titleIn = c.querySelector('.dg-title');
    titleIn.value = (card && card.title) || opts.title || '';
    img.src = fileUrl(opts.src || card.src);

    function draw() {
      layer.innerHTML = boxes.map((b, i) =>
        '<div class="dg-box' + (i === sel ? ' is-sel' : '') + (b.label ? '' : ' is-empty') + '" data-i="' + i + '" style="left:'
        + (b.x * 100) + '%;top:' + (b.y * 100) + '%;width:' + (b.w * 100) + '%;height:' + (b.h * 100) + '%">'
        + '<span>' + (i + 1) + '</span></div>').join('');
      list.innerHTML = boxes.length
        ? boxes.map((b, i) =>
            '<div class="dg-item' + (i === sel ? ' is-sel' : '') + '" data-i="' + i + '"><span class="dg-n">' + (i + 1) + '</span>'
            + '<input value="' + esc(b.label) + '" placeholder="What is this part?" maxlength="80">'
            + '<button type="button" class="dg-rm" title="Remove this cover">\u00D7</button></div>').join('')
        : '<div class="dg-empty">No covers yet. Drag over a label on the picture, or press Find labels automatically.</div>';
    }
    draw();

    // Drag to make a box
    let start = null, ghost = null;
    const pos = e => {
      const r = img.getBoundingClientRect();
      return { x: Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)),
               y: Math.max(0, Math.min(1, (e.clientY - r.top) / r.height)) };
    };
    layer.addEventListener('mousedown', e => {
      if (e.button !== 0) return;
      const hit = e.target.closest('.dg-box');
      if (hit) { select(+hit.dataset.i, true); e.preventDefault(); return; }
      start = pos(e);
      ghost = document.createElement('div');
      ghost.className = 'dg-box is-ghost';
      layer.appendChild(ghost);
      e.preventDefault();
    });
    const move = e => {
      if (!start) return;
      const p = pos(e);
      const x = Math.min(p.x, start.x), y = Math.min(p.y, start.y);
      Object.assign(ghost.style, { left: x * 100 + '%', top: y * 100 + '%',
        width: Math.abs(p.x - start.x) * 100 + '%', height: Math.abs(p.y - start.y) * 100 + '%' });
    };
    const up = e => {
      if (!start) return;
      const p = pos(e);
      const b = { x: Math.min(p.x, start.x), y: Math.min(p.y, start.y),
                  w: Math.abs(p.x - start.x), h: Math.abs(p.y - start.y), label: '' };
      start = null;
      if (ghost) ghost.remove();
      if (b.w < 0.012 || b.h < 0.012) return;           // a click, not a drag
      boxes.push(b); dirty = true;
      select(boxes.length - 1, true);
    };
    document.addEventListener('mousemove', move);
    document.addEventListener('mouseup', up);

    function select(i, focus) {
      sel = i; draw();
      if (focus) {
        const inp = list.querySelector('.dg-item[data-i="' + i + '"] input');
        if (inp) { inp.focus(); inp.select(); }
      }
    }
    list.addEventListener('input', e => {
      const it = e.target.closest('.dg-item');
      if (!it) return;
      boxes[+it.dataset.i].label = e.target.value;
      dirty = true;
      const box = layer.querySelector('.dg-box[data-i="' + it.dataset.i + '"]');
      if (box) box.classList.toggle('is-empty', !e.target.value.trim());
    });
    list.addEventListener('focusin', e => {
      const it = e.target.closest('.dg-item');
      if (it && +it.dataset.i !== sel) {
        sel = +it.dataset.i;
        layer.querySelectorAll('.dg-box').forEach(b => b.classList.toggle('is-sel', +b.dataset.i === sel));
        list.querySelectorAll('.dg-item').forEach(b => b.classList.toggle('is-sel', +b.dataset.i === sel));
      }
    });
    list.addEventListener('keydown', e => {
      if (e.key === 'Enter') {
        const it = e.target.closest('.dg-item');
        const next = it && it.nextElementSibling && it.nextElementSibling.querySelector('input');
        if (next) next.focus(); else e.target.blur();
      }
    });
    list.addEventListener('click', e => {
      const rm = e.target.closest('.dg-rm');
      if (!rm) return;
      boxes.splice(+rm.closest('.dg-item').dataset.i, 1);
      sel = -1; dirty = true; draw();
    });
    // Delete key removes the selected cover (not while typing)
    m.addEventListener('keydown', e => {
      if ((e.key === 'Delete') && sel >= 0 && e.target.tagName !== 'INPUT') {
        boxes.splice(sel, 1); sel = -1; dirty = true; draw();
      }
      if (e.key === 'Escape') close();
    });

    c.querySelector('.dg-find').onclick = async () => {
      const btn = c.querySelector('.dg-find');
      btn.disabled = true; msg.textContent = 'Looking for labels\u2026';
      try {
        const r = await fetch('/api/diagrams/find-labels', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ folder: folder(), src: opts.src || card.src }),
        });
        const d = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(d.error || 'Could not find labels.');
        const found = d.boxes || [];
        // Keep covers already there; add the new ones that don't overlap them
        const overlaps = (a, b) => !(a.x > b.x + b.w || b.x > a.x + a.w || a.y > b.y + b.h || b.y > a.y + a.h);
        const add = found.filter(f => !boxes.some(b => overlaps(b, f)));
        boxes = boxes.concat(add);
        dirty = dirty || add.length > 0;
        sel = -1; draw();
        msg.textContent = add.length ? 'Found ' + add.length + ' label' + (add.length === 1 ? '' : 's') + '. Check the names.'
                                     : 'No new labels found. Drag over them yourself.';
      } catch (err) {
        msg.textContent = err.message;
      } finally {
        btn.disabled = false;
      }
    };

    function close(force) {
      if (!force && dirty && !confirm('Close without saving these covers?')) return;
      document.removeEventListener('mousemove', move);
      document.removeEventListener('mouseup', up);
      m._close();
    }
    c.querySelector('.dg-x').onclick = () => close();
    c.querySelector('.dg-cancel').onclick = () => close();
    m.addEventListener('mousedown', e => { if (e.target === m) close(); });

    c.querySelector('.dg-save').onclick = async () => {
      const unnamed = boxes.filter(b => !String(b.label || '').trim()).length;
      if (!boxes.length) { msg.textContent = 'Add at least one cover first.'; return; }
      if (unnamed) { msg.textContent = 'Type a name for every cover (' + unnamed + ' still empty).'; select(boxes.findIndex(b => !String(b.label || '').trim()), true); return; }
      const save = c.querySelector('.dg-save');
      save.disabled = true; msg.textContent = 'Saving\u2026';
      try {
        const r = await fetch('/api/diagrams/save', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ folder: folder(), diagram: {
            id: card && card.id, src: opts.src || card.src, title: titleIn.value,
            slide: opts.slide != null ? opts.slide : (card && card.slide), boxes } }),
        });
        const d = await r.json().catch(() => ({}));
        if (!r.ok || !d.ok) throw new Error(d.error || 'Could not save.');
        close(true);
        await load(true);
        toast('Diagram cards saved');
        if (opts.onSaved) opts.onSaved(d.diagram);
      } catch (err) {
        save.disabled = false; msg.textContent = err.message;
      }
    };
    if (card) c.querySelector('.dg-del').onclick = async () => {
      if (!confirm('Delete the label cards for this picture? The picture itself stays.')) return;
      await fetch('/api/diagrams/delete', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ folder: folder(), id: card.id }) });
      close(true);
      await load(true);
      toast('Diagram cards deleted');
      if (opts.onSaved) opts.onSaved(null);
    };
    titleIn.addEventListener('input', () => { dirty = true; });
  }

  // ── Study ───────────────────────────────────────────────────
  // Every cover is one card. "Hide all" covers every label (harder);
  // "Hide one" shows the other labels as hints.
  function study(cards, startMode) {
    cards = (cards || []).filter(c => (c.boxes || []).length);
    if (!cards.length) return;
    let queue = [];
    cards.forEach(cd => cd.boxes.forEach((b, bi) => queue.push({ cd, bi })));
    // Mix each diagram's parts, keep diagrams together
    queue = cards.flatMap(cd => shuffle(cd.boxes.map((_, bi) => ({ cd, bi }))));
    let mode = startMode || 'all';
    let i = 0, shown = false, timer = null;
    const missed = [];
    let right = 0;
    const m = modal('dg-study');
    const c = m.firstChild;

    function render() {
      if (i >= queue.length) return finish();
      const { cd, bi } = queue[i];
      shown = false;
      c.innerHTML =
          '<div class="dg-head"><div class="dg-h">' + esc(cd.title || 'Diagram') + '</div>'
        +   '<div class="dg-mode"><button type="button" data-m="all" class="' + (mode === 'all' ? 'on' : '') + '" title="Every label is covered">Hide all</button>'
        +   '<button type="button" data-m="one" class="' + (mode === 'one' ? 'on' : '') + '" title="Only the asked label is covered">Hide one</button></div>'
        +   '<button type="button" class="dg-x" title="Close">\u00D7</button></div>'
        + '<div class="dg-prog"><div style="width:' + (i / queue.length * 100) + '%"></div></div>'
        + '<div class="dg-q">What is part <b>' + (bi + 1) + '</b>?</div>'
        + '<div class="dg-stage dg-study-stage"><img alt="" draggable="false"><div class="dg-layer"></div></div>'
        + '<div class="dg-answer">'
        +   '<input class="dg-type" placeholder="Type it (or just think it), then press Enter" maxlength="80">'
        +   '<button type="button" class="dg-show">Show</button>'
        + '</div>'
        + '<div class="dg-result"></div>';
      c.querySelector('img').src = fileUrl(cd.src);
      const layer = c.querySelector('.dg-layer');
      layer.innerHTML = cd.boxes.map((b, k) => {
        const hide = k === bi || mode === 'all';
        return '<div class="dg-box dg-cover' + (k === bi ? ' is-ask' : '') + (hide ? '' : ' is-open') + '" data-k="' + k + '" style="left:'
          + (b.x * 100) + '%;top:' + (b.y * 100) + '%;width:' + (b.w * 100) + '%;height:' + (b.h * 100) + '%">'
          + (k === bi ? '<span>' + (k + 1) + '</span>' : (hide ? '' : ''))
          + '</div>';
      }).join('');
      const input = c.querySelector('.dg-type');
      input.focus();
      input.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); shown ? next(isRight(input.value, cd.boxes[bi].label)) : reveal(); } });
      c.querySelector('.dg-show').onclick = reveal;
      c.querySelector('.dg-x').onclick = () => m._close();
      c.querySelectorAll('.dg-mode button').forEach(b => b.onclick = () => { mode = b.dataset.m; render(); });
    }

    function reveal() {
      if (shown) return;
      shown = true;
      const { cd, bi } = queue[i];
      const label = cd.boxes[bi].label;
      const ask = c.querySelector('.dg-box.is-ask');
      ask.classList.add('is-shown');
      ask.innerHTML = '<span class="dg-lbl">' + esc(label) + '</span>';
      const typed = c.querySelector('.dg-type').value.trim();
      const ok = typed && isRight(typed, label);
      c.querySelector('.dg-answer').innerHTML = '';
      if (typed) {
        // They typed an answer: the app already knows if it's right, so no
        // "Got it / Missed it" press. Move on by itself (or on Enter / click).
        c.querySelector('.dg-result').innerHTML =
            '<div class="dg-truth ' + (ok ? 'is-right' : 'is-wrong') + '">'
          + (ok ? '\u2705 Right: ' : '\u274C You typed \u201C' + esc(typed) + '\u201D. It\u2019s ')
          + '<b>' + esc(label) + '</b></div>'
          + '<div class="dg-rate"><button type="button" class="dg-next is-main">Next \u2192</button></div>'
          + '<div class="dg-auto">Next one in a moment\u2026</div>';
        const here = i;
        const go = () => { if (i === here && shown && document.body.contains(c)) next(ok); };
        const btn = c.querySelector('.dg-next');
        btn.onclick = go;
        btn.focus();
        timer = setTimeout(go, ok ? 1200 : 2600);
        if (window.soundCorrect && ok) soundCorrect();
        if (window.soundWrong && !ok) soundWrong();
        return;
      }
      // Nothing typed ("just think it"): only the student knows, so ask.
      c.querySelector('.dg-result').innerHTML =
          '<div class="dg-truth">It\u2019s <b>' + esc(label) + '</b></div>'
        + '<div class="dg-rate">'
        +   '<button type="button" class="dg-miss">Missed it</button>'
        +   '<button type="button" class="dg-got">Got it</button>'
        + '</div>';
      const got = c.querySelector('.dg-got'), miss = c.querySelector('.dg-miss');
      got.onclick = () => next(true);
      miss.onclick = () => next(false);
      got.focus();
    }

    function next(ok) {
      clearTimeout(timer);
      if (ok) right++; else missed.push(queue[i]);
      i++;
      render();
    }

    function finish() {
      const total = queue.length;
      c.innerHTML =
          '<div class="dg-head"><div class="dg-h">Done!</div><button type="button" class="dg-x" title="Close">\u00D7</button></div>'
        + '<div class="dg-done"><div class="dg-score">' + right + ' / ' + total + '</div>'
        + '<div>' + (missed.length ? 'You missed ' + missed.length + ' part' + (missed.length === 1 ? '' : 's') + ':' : 'You named every part.') + '</div>'
        + (missed.length ? '<ul>' + missed.map(q => '<li>' + esc(q.cd.boxes[q.bi].label) + '</li>').join('') + '</ul>' : '')
        + '<div class="dg-rate">'
        + (missed.length ? '<button type="button" class="dg-again is-main">Practice the missed ones</button>' : '')
        + '<button type="button" class="dg-all">Start over</button>'
        + '<button type="button" class="dg-close">Close</button></div></div>';
      c.querySelector('.dg-x').onclick = c.querySelector('.dg-close').onclick = () => m._close();
      c.querySelector('.dg-all').onclick = () => { queue = shuffle(queue.concat(missed).filter((q, k, a) => a.indexOf(q) === k)); reset(); };
      const again = c.querySelector('.dg-again');
      if (again) again.onclick = () => { queue = shuffle(missed.slice()); reset(); };
      if (window.soundComplete) soundComplete(Math.round(right / total * 100));
    }
    function reset() { i = 0; right = 0; missed.length = 0; render(); }
    m.addEventListener('keydown', e => { if (e.key === 'Escape') m._close(); });
    render();
  }

  function shuffle(a) {
    for (let k = a.length - 1; k > 0; k--) { const j = Math.floor(Math.random() * (k + 1)); [a[k], a[j]] = [a[j], a[k]]; }
    return a;
  }

  // ── Flashcards tab: the diagram deck ────────────────────────
  async function renderDeck(el) {
    if (!el) return;
    if (!folder()) { el.innerHTML = ''; return; }
    await load(true);
    const cards = cache.cards;
    const pics = await pictureChoices();
    if (!cards.length && !pics.length) { el.innerHTML = ''; return; }
    const parts = cards.reduce((n, c) => n + c.boxes.length, 0);
    el.innerHTML =
        '<div class="dg-deck">'
      +   '<div class="dg-deck-head"><div><b>\uD83D\uDDBC Diagram cards</b>'
      +   (cards.length ? '<span class="dg-deck-sub">' + parts + ' part' + (parts === 1 ? '' : 's') + ' on ' + cards.length + ' picture' + (cards.length === 1 ? '' : 's') + '</span>'
                        : '<span class="dg-deck-sub">Cover the labels on a picture, then name each part</span>') + '</div>'
      +   (cards.length ? '<button type="button" class="dg-study-all">Study all</button>' : '') + '</div>'
      +   (pics.length ? '<div class="dg-callout"><div class="dg-callout-i">\uD83C\uDFF7</div>'
        + '<div class="dg-callout-t"><b>Turn any diagram into flashcards</b>'
        + '<span>Pick a slide or a picture from your notes. Quick Notes can find the labels for you, or you drag over them yourself. Then quiz yourself on every part.</span></div>'
        + '<button type="button" class="dg-new">+ Make diagram cards</button></div>' : '')
      +   '<div class="dg-thumbs">'
      +     cards.map(cd => '<div class="dg-thumb" data-id="' + cd.id + '"><img src="' + esc(fileUrl(cd.src)) + '" alt="" loading="lazy">'
            + '<div class="dg-thumb-t">' + esc(cd.title || 'Diagram') + '</div><div class="dg-thumb-n">' + cd.boxes.length + ' parts</div>'
            + '<div class="dg-thumb-b"><button type="button" class="dg-go">Study</button><button type="button" class="dg-ed">Edit</button></div></div>').join('')
      +   '</div>'
      + '</div>';
    const byId = id => cards.find(c => c.id === id);
    el.querySelectorAll('.dg-thumb').forEach(t => {
      t.querySelector('.dg-go').onclick = () => study([byId(t.dataset.id)]);
      t.querySelector('.dg-ed').onclick = () => edit({ card: byId(t.dataset.id), onSaved: () => renderDeck(el) });
    });
    const sa = el.querySelector('.dg-study-all');
    if (sa) sa.onclick = () => study(cards);
    const nw = el.querySelector('.dg-new');
    if (nw) nw.onclick = () => pickPicture(pics, p => edit({ src: p.src, title: p.title, slide: p.slide, onSaved: () => renderDeck(el) }));
  }

  // Pictures this lecture has: slides + pictures in the notes
  async function pictureChoices() {
    const out = [];
    const f = folder();
    if (!f) return out;
    const entry = window._currentResultsEntry || {};
    if (entry.slides) {
      try {
        const r = await fetch('/api/slides?folder=' + encodeURIComponent(f));
        const d = await r.json();
        (d.slides || []).forEach(s => { if (s.image) out.push({ src: 'slides/' + s.image, title: s.title || 'Slide ' + s.n, slide: s.n, label: 'Slide ' + s.n }); });
      } catch (e) {}
    }
    const re = /!\[([^\]\n]*)\]\(images\/([a-f0-9]{32}\.(?:png|jpg|gif|webp))\)/g;
    let mm, k = 0;
    while ((mm = re.exec(window._currentNotesText || ''))) {
      if (entry.slides && /^Slide \d+/.test(mm[1])) continue;   // same picture as a slide above
      mm = [mm[0], mm[2]];
      k++;
      out.push({ src: 'images/' + mm[1], title: 'Picture ' + k, label: 'Notes picture ' + k });
    }
    return out;
  }

  function pickPicture(pics, then) {
    const m = modal('dg-pick');
    const c = m.firstChild;
    // Esc or a click outside the window closes it
    m.tabIndex = -1;
    setTimeout(() => m.focus(), 0);
    m.addEventListener('keydown', e => { if (e.key === 'Escape') m._close(); });
    m.addEventListener('click', e => { if (e.target === m) m._close(); });
    const used = new Set(all().map(x => x.src));
    c.innerHTML = '<div class="dg-head"><div class="dg-h">Pick a picture</div><button type="button" class="dg-x">\u00D7</button></div>'
      + '<div class="dg-pick-grid">' + pics.map((p, i) =>
          '<button type="button" data-i="' + i + '"' + (used.has(p.src) ? ' class="is-used" title="Already has cards: opens them"' : '') + '><img src="' + esc(fileUrl(p.src)) + '" alt="" loading="lazy"><span>'
          + esc(p.label) + (used.has(p.src) ? ' \u00B7 has cards' : '') + '</span></button>').join('') + '</div>';
    c.querySelector('.dg-x').onclick = () => m._close();
    m.addEventListener('mousedown', e => { if (e.target === m) m._close(); });
    c.querySelectorAll('.dg-pick-grid button').forEach(b => b.onclick = () => {
      const p = pics[+b.dataset.i];
      m._close();
      const existing = all().find(x => x.src === p.src);
      if (existing) edit({ card: existing, onSaved: () => renderDeck(document.getElementById('diagramDeck')) });
      else then(p);
    });
  }

  // ── Practice test: "Which part is highlighted?" ─────────────
  function testQuestions(max) {
    const cards = cache.folder === folder() ? cache.cards : [];
    const labels = [...new Set(cards.flatMap(c => c.boxes.map(b => b.label.trim())).filter(Boolean))];
    if (labels.length < 2) return [];
    const parts = shuffle(cards.flatMap(c => c.boxes.map((b, bi) => ({ c, bi }))));
    const out = [];
    const seen = new Set();
    for (const { c, bi } of parts) {
      if (out.length >= (max || 3)) break;
      const right = c.boxes[bi].label.trim();
      if (!right || seen.has(norm(right))) continue;
      seen.add(norm(right));
      // Wrong choices: other parts of the same picture first, then others
      const same = shuffle(c.boxes.map(b => b.label.trim()).filter(l => l && norm(l) !== norm(right)));
      const other = shuffle(labels.filter(l => norm(l) !== norm(right) && !same.includes(l)));
      const wrong = [...new Set(same.concat(other))].slice(0, 3);
      const choices = shuffle([right].concat(wrong));
      out.push({
        type: 'mc', question: 'Which part of the diagram is highlighted?',
        choices: choices.map(esc), correct_index: choices.indexOf(right),
        diagram: { src: c.src, folder: folder(), boxes: c.boxes.map(b => ({ x: b.x, y: b.y, w: b.w, h: b.h })), ask: bi, title: c.title },
      });
    }
    return out;
  }

  // Put the diagram questions among the AI questions, spread out
  function mixIntoTest(questions) {
    const extra = testQuestions(3);
    if (!extra.length) return questions;
    const out = questions.filter(q => !q.diagram);
    extra.forEach((q, k) => {
      const at = Math.min(out.length, Math.round((k + 1) * out.length / (extra.length + 1)));
      out.splice(at, 0, q);
    });
    return out;
  }

  function figure(d) {
    const fig = document.createElement('div');
    fig.className = 'dg-stage dg-test-fig';
    fig.innerHTML = '<img alt="" draggable="false"><div class="dg-layer">'
      + d.boxes.map((b, k) => '<div class="dg-box dg-cover' + (k === d.ask ? ' is-ask' : '') + '" style="left:' + (b.x * 100) + '%;top:'
        + (b.y * 100) + '%;width:' + (b.w * 100) + '%;height:' + (b.h * 100) + '%">' + (k === d.ask ? '<span>?</span>' : '') + '</div>').join('')
      + '</div>';
    fig.querySelector('img').src = fileUrl(d.src, d.folder);
    return fig;
  }

  // A clear button under every picture in the Notes tab
  async function decorate(el) {
    if (!el || !document.body.contains(el)) return;
    const figs = [...el.querySelectorAll('.nv-img')].filter(f => f.querySelector('img[data-name]'));
    if (!figs.length) return;
    const cards = await load(true);
    figs.forEach(f => {
      const src = 'images/' + f.querySelector('img').dataset.name;
      let bar = f.querySelector('.nv-img-cards');
      if (!bar) { bar = document.createElement('div'); bar.className = 'nv-img-cards'; f.appendChild(bar); }
      // A slide placed in the notes uses the slide's own cards
      const sm = /^Slide (\d+)/.exec(f.querySelector('img').getAttribute('alt') || '');
      const cd = cards.find(c => c.src === src) || (sm ? cards.find(c => c.slide === +sm[1]) : null);
      const redo = () => decorate(el);
      if (cd) {
        bar.innerHTML = '<button type="button" class="nv-cards-go">\uD83C\uDFF7 Study the labels (' + cd.boxes.length + ')</button>'
          + '<button type="button" class="nv-cards-ed">Edit labels</button>';
        bar.querySelector('.nv-cards-go').onclick = () => study([cd]);
        bar.querySelector('.nv-cards-ed').onclick = () => edit({ card: cd, onSaved: redo });
      } else {
        bar.innerHTML = '<button type="button" class="nv-cards-make">\uD83C\uDFF7 Turn this picture into label flashcards</button>';
        // Name it after the slide, or the notes heading just above the picture
        const altTxt = (f.querySelector('img').getAttribute('alt') || '').replace(/^Slide \d+:\s*/, '');
        const above = [...el.querySelectorAll('h2, h3, h4, h5')].filter(h => h.compareDocumentPosition(f) & Node.DOCUMENT_POSITION_FOLLOWING).pop();
        const heading = (sm && altTxt) || (above ? above.textContent.trim().slice(0, 120) : '');
        const useSrc = sm && (window._currentResultsEntry || {}).slides ? 'slides/' + String(+sm[1]).padStart(3, '0') + '.png' : src;
        bar.querySelector('.nv-cards-make').onclick = () => edit({ src: useSrc, title: heading || 'Diagram', slide: sm ? +sm[1] : undefined, onSaved: redo, autoFind: true });
      }
    });
  }

  window.qnDiagrams = { load, edit, study, renderDeck, decorate, testQuestions, mixIntoTest, figure, pictureChoices,
                        _isRight: isRight };
})();
