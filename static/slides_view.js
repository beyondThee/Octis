/*
 * slides_view.js
 * ==============
 * The Slides tab, for lectures made from an uploaded PowerPoint or PDF.
 * Every slide in order, as a picture, with:
 *   - its speaker notes
 *   - the flashcards that came from it (matched by shared words, free)
 *   - "Add to my notes"     puts the slide picture in the notes editor
 *   - "Study the labels"    label-the-diagram cards (static/diagrams.js)
 *
 * qnSlides.show(entry)   after a lecture opens: shows/hides the tab button
 * qnSlides.render()      fills the tab (called when the tab opens)
 */
(function () {
  'use strict';

  const esc = s => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const folder = () => (window._currentResultsEntry || {}).folder || '';
  const url = (src) => '/api/lecture-file?folder=' + encodeURIComponent(folder()) + '&path=' + encodeURIComponent(src);
  let data = null;          // {folder, slides, drawn_by}

  // Words for matching flashcards to slides (same idea as Find in transcript)
  const STOP = new Set(('about above after again also because been before being below between both could '
    + 'does doing down during each from have having here into just more most other over same should some '
    + 'such than that their them then there these they this those through under until very were what when '
    + 'where which while will with would your which what slide speaker notes').split(' '));
  function words(s) {
    return (String(s || '').toLowerCase().match(/[a-z][a-z0-9'-]{3,}/g) || [])
      .map(w => w.replace(/'s$/, '').replace(/([^s])s$/, '$1')).filter(w => !STOP.has(w));
  }

  // Each flashcard goes to the slide it shares the most (rare) words with
  function cardsBySlide(slides, cards) {
    const sets = slides.map(s => new Set(words((s.title || '') + ' ' + (s.text || '') + ' ' + (s.notes || ''))));
    const df = new Map();
    sets.forEach(st => st.forEach(w => df.set(w, (df.get(w) || 0) + 1)));
    const out = slides.map(() => []);
    cards.forEach(c => {
      const ws = new Set(words(c.q + ' ' + c.a));
      let best = -1, bestScore = 0, second = 0;
      sets.forEach((st, i) => {
        let sc = 0;
        ws.forEach(w => { if (st.has(w)) sc += Math.log(1 + slides.length / df.get(w)); });
        if (sc > bestScore) { second = bestScore; bestScore = sc; best = i; }
        else if (sc > second) second = sc;
      });
      // Only when it clearly fits one slide
      if (best >= 0 && bestScore >= 1.5) out[best].push(c);
    });
    return out;
  }

  function tabBtn() { return document.getElementById('slidesTabBtn'); }

  function show(entry) {
    data = null;
    const btn = tabBtn();
    const box = document.getElementById('tab-slides');
    if (box) box.innerHTML = '';
    if (btn) btn.style.display = entry && entry.slides && entry.folder ? '' : 'none';
  }

  async function render() {
    const el = document.getElementById('tab-slides');
    if (!el) return;
    const f = folder();
    if (!data || data.folder !== f) {
      el.innerHTML = '<div class="sl-wait">Loading your slides\u2026</div>';
      try {
        const r = await fetch('/api/slides?folder=' + encodeURIComponent(f));
        const d = await r.json();
        data = { folder: f, slides: d.slides || [], drawn_by: d.drawn_by, source: d.source };
      } catch (e) {
        el.innerHTML = '<div class="sl-wait">Couldn\u2019t load the slides. Try again in a moment.</div>';
        return;
      }
    }
    const cards = (window.qnDiagrams ? await qnDiagrams.load(true) : []);
    const cardFor = n => cards.find(c => c.slide === n || c.src === 'slides/' + String(n).padStart(3, '0') + '.png');
    const fc = (typeof fcCards !== 'undefined' ? fcCards : []).filter(c => c.q && c.a);
    const bySlide = cardsBySlide(data.slides, fc);
    const what = data.source === 'pdf' ? 'pages' : 'slides';

    if (!data.slides.length) { el.innerHTML = '<div class="sl-wait">This lecture has no slides saved.</div>'; return; }
    el.innerHTML =
        '<div class="sl-top"><b>' + data.slides.length + ' ' + what + '</b>'
      + (cards.length ? ' \u00B7 ' + cards.length + ' with label cards' : '')
      + '<span class="sl-jump">Go to <select class="sl-go">' + data.slides.map(s =>
          '<option value="' + s.n + '">' + s.n + '. ' + esc((s.title || '').slice(0, 50)) + '</option>').join('') + '</select></span></div>'
      + (data.drawn_by === 'drawn'
          ? '<div class="sl-note">PowerPoint isn\u2019t on this PC, so Quick Notes drew these slides itself. Fonts and effects may look a little different.</div>' : '')
      + data.slides.map((s, i) => {
          const card = cardFor(s.n);
          const mine = bySlide[i];
          return '<section class="sl-slide" data-n="' + s.n + '">'
            + '<div class="sl-head"><span class="sl-num">' + s.n + '</span><span class="sl-title">' + esc(s.title || 'Slide ' + s.n) + '</span></div>'
            + (s.image ? '<div class="sl-img"><img src="' + esc(url('slides/' + s.image)) + '" alt="Slide ' + s.n + '" loading="lazy" title="Click to see it bigger"></div>'
                       : '<div class="sl-text">' + esc(s.text).replace(/\n/g, '<br>') + '</div>')
            + '<div class="sl-actions">'
            +   (s.image ? '<button type="button" class="sl-add">\uFF0B Add to my notes</button>' : '')
            +   (card ? '<button type="button" class="sl-study is-main">\uD83C\uDFF7 Study the labels (' + card.boxes.length + ')</button>'
                      + '<button type="button" class="sl-edit">Edit labels</button>'
                      : (s.image ? '<button type="button" class="sl-make">\uD83C\uDFF7 Make label cards</button>' : ''))
            + '</div>'
            + (s.notes ? '<div class="sl-notes"><div class="sl-label">Speaker notes</div>' + esc(s.notes).replace(/\n/g, '<br>') + '</div>' : '')
            + (mine.length ? '<details class="sl-cards"><summary>Flashcards from this slide (' + mine.length + ')</summary>'
                + mine.map(c => '<button type="button" class="sl-fc"><span class="sl-fc-q">' + esc(c.q) + '</span><span class="sl-fc-a">' + esc(c.a) + '</span><span class="sl-fc-hint">Click to see the answer</span></button>').join('')
                + '</details>' : '')
            + '</section>';
        }).join('');

    const slideOf = node => data.slides.find(s => s.n === +node.closest('.sl-slide').dataset.n);
    el.querySelector('.sl-go').onchange = e => {
      const sec = el.querySelector('.sl-slide[data-n="' + e.target.value + '"]');
      if (sec) el.scrollTo({ top: el.scrollTop + sec.getBoundingClientRect().top - el.getBoundingClientRect().top - 8, behavior: 'smooth' });
    };
    el.querySelectorAll('.sl-img img').forEach(img => img.onclick = () => {
      const box = document.createElement('div');
      box.className = 'nv-lightbox';
      box.innerHTML = '<img alt="">';
      box.firstChild.src = img.src;
      const close = () => { box.remove(); document.removeEventListener('keydown', onKey); };
      const onKey = e => { if (e.key === 'Escape') close(); };
      box.onclick = close;
      document.addEventListener('keydown', onKey);
      document.body.appendChild(box);
    });
    el.querySelectorAll('.sl-fc').forEach(b => b.onclick = () => b.classList.toggle('is-flipped'));
    el.querySelectorAll('.sl-add').forEach(b => b.onclick = () => addToNotes(slideOf(b), b));
    const refresh = () => render();
    el.querySelectorAll('.sl-make').forEach(b => b.onclick = () => {
      const s = slideOf(b);
      qnDiagrams.edit({ src: 'slides/' + s.image, title: s.title || 'Slide ' + s.n, slide: s.n,
                        boxes: [], onSaved: refresh });
      // Start with the labels Quick Notes can find on its own
      setTimeout(() => { const f = document.querySelector('.dg-edit .dg-find'); if (f) f.click(); }, 50);
    });
    el.querySelectorAll('.sl-study').forEach(b => b.onclick = () => qnDiagrams.study([cardFor(slideOf(b).n)]));
    el.querySelectorAll('.sl-edit').forEach(b => b.onclick = () => qnDiagrams.edit({ card: cardFor(slideOf(b).n), onSaved: refresh }));
  }

  async function addToNotes(s, btn) {
    if (!window._notesCanEdit || !window.qnNotesEditor) {
      if (window.flashSaved) flashSaved('These notes can\u2019t be edited.', true, 3000);
      return;
    }
    btn.disabled = true;
    try {
      const r = await fetch('/api/slides/to-notes', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ folder: folder(), slide: s.n }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || !d.name) throw new Error(d.error || 'Could not add the slide.');
      // Open the Notes tab in edit mode with the slide at the end
      const notesBtn = [...document.querySelectorAll('.tab-btn')].find(b => b.textContent.trim() === 'Notes');
      if (typeof switchTab === 'function') switchTab('notes', notesBtn);
      if (!qnNotesEditor.isOpen()) qnStartEditNotes();
      qnNotesEditor.addImage(d.name);
      if (window.flashSaved) flashSaved('Slide added at the end. Use the \u2191 \u2193 arrows to move it, then Save notes.', false, 4500);
    } catch (e) {
      if (window.flashSaved) flashSaved(e.message, true, 4000);
    } finally {
      btn.disabled = false;
    }
  }

  window.qnSlides = { show, render, _cardsBySlide: cardsBySlide };
})();
