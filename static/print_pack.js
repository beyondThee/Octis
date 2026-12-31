/*
 * print_pack.js
 * =============
 * "Print / Save PDF" for a lecture. The student ticks what they want:
 *   - Study notes        (the formatted notes, answers at the end)
 *   - Cheat sheet        (one page: key terms + "Know this cold")
 *   - Fold-over cards    (question left, answer right, fold down the middle)
 *   - Paper practice test (blank lines to write on)
 *   - Answer key         (its own last page, so no peeking)
 * plus two reading options: bigger text and an easy-to-read font.
 *
 * It builds one self-contained HTML page (no scripts, no outside files).
 * In the desktop app, Electron turns it into a PDF or opens the print box
 * (see electron/preload.js + main.js). In a plain browser it falls back to
 * the browser's own print box.
 */
(function () {
  'use strict';

  function esc(s) {
    return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;')
      .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }
  function strip(s) { return String(s || '').replace(/\*\*|__|`/g, ''); }

  // ── Gather what this lecture has ──────────────────────────────
  function lectureData() {
    const notes = window._currentNotesText || '';
    const title = (document.getElementById('titleText') || {}).textContent || 'Lecture';
    const meta  = (document.getElementById('resultsMeta') || {}).textContent || '';
    const date  = meta.replace(/^Saved\s*·\s*/, '').split('·')[0].trim();

    let cards = [];
    try { cards = (typeof fcCards !== 'undefined' ? fcCards : []).filter(c => c.q && c.a); } catch (e) {}

    let test = [];
    try { test = (typeof practiceQuestions !== 'undefined' ? practiceQuestions : []).slice(); } catch (e) {}

    // The study guide's own practice questions, used when no test is made yet
    const notesQs = [];
    const re = /^\s*Q[:.]\s*(.+?)\s*\n\s*A[:.]\s*(.+)$/gm;
    let m;
    while ((m = re.exec(notes))) notesQs.push({ type: 'open', question: strip(m[1]), model_answer: strip(m[2]) });

    return { title: title.trim(), date, notes, cards, test, notesQs };
  }

  // ── Pictures in the notes ─────────────────────────────────────
  // The printout is one self-contained page, so each picture is put in as
  // data (not a link to the app). Loaded when the Print box opens.
  const imgCache = {};
  function loadImages(notes) {
    const names = [...String(notes || '').matchAll(/\]\(images\/([a-f0-9]{32}\.(?:png|jpg|gif|webp))\)/g)].map(m => m[1]);
    return Promise.all(names.filter(n => !(n in imgCache)).map(n =>
      fetch(window.qnNotesImageUrl(n))
        .then(r => r.ok ? r.blob() : null)
        .then(b => b && new Promise(res => {
          const fr = new FileReader();
          fr.onload = () => res(fr.result);
          fr.onerror = () => res(null);
          fr.readAsDataURL(b);
        }))
        .catch(() => null)
        .then(url => { imgCache[n] = url || ''; })));
  }

  // ── Parts of the printout ─────────────────────────────────────
  function notesPart(d) {
    const box = document.createElement('div');
    window.renderNotes(d.notes, box);
    box.querySelectorAll('.nv-toolbar, .nv-find, .nv-weak, .nv-editbar, .nv-img-cards').forEach(x => x.remove());
    box.querySelectorAll('.nv-img').forEach(f => {
      const img = f.querySelector('img');
      const data = img && imgCache[img.dataset.name];
      if (data) { img.src = data; img.removeAttribute('title'); } else f.remove();
    });
    const answers = [];
    box.querySelectorAll('.nv-quiz').forEach(q => {
      const a = q.querySelector('.nv-a > div');
      answers.push(a ? a.innerHTML : '');
      const n = answers.length;
      q.querySelector('.nv-quiz-label').textContent = 'Practice question ' + n;
      const det = q.querySelector('.nv-a');
      if (det) det.outerHTML = '<div class="p-hint">Answer ' + n + ' is at the end of the notes.</div>';
    });
    // <details> would print closed in some viewers: turn them into plain blocks
    let html = box.innerHTML
      .replace(/<details class="nv-section"[^>]*>/g, '<section class="nv-section">')
      .replace(/<\/details>/g, '</section>')
      .replace(/<summary>/g, '<div class="p-sec-title">').replace(/<\/summary>/g, '</div>');
    if (answers.length) {
      html += '<div class="p-answers"><h3>Practice question answers</h3><ol>'
        + answers.map(a => '<li>' + a + '</li>').join('') + '</ol></div>';
    }
    return '<div class="part">' + head(d, 'Study notes') + '<div class="p-notes">' + html + '</div></div>';
  }

  function cheatPart(d) {
    const blocks = window._notesParse(d.notes || '');
    const levels = blocks.filter(b => b.type === 'h').map(b => b.level);
    const top = levels.length ? Math.min(...levels) : 0;
    const secs = [];
    let cur = null, mode = null;
    for (const b of blocks) {
      if (b.type === 'h' && b.level === top) { cur = { title: b.text, terms: [], know: [], bullets: [] }; secs.push(cur); mode = null; continue; }
      if (!cur) continue;
      const text = b.text || (b.items || []).map(i => i.text).join(' ');
      (text.match(/\*\*([^*]+)\*\*/g) || []).forEach(t => {
        const k = t.slice(2, -2).trim();
        if (k && !cur.terms.includes(k) && cur.terms.length < 10) cur.terms.push(k);
      });
      if (b.type === 'h') { mode = /know this cold|must know|key point/i.test(b.text) ? 'know' : (/question/i.test(b.text) ? 'q' : null); continue; }
      if (b.type === 'list') {
        const items = b.items.filter(i => i.depth === 0).map(i => i.text);
        if (mode === 'know') cur.know.push(...items);
        else if (mode !== 'q') cur.bullets.push(...items);
      }
    }
    if (!secs.length) return '';
    const body = secs.map(s => {
      const must = (s.know.length ? s.know : s.bullets.slice(0, 3));
      return '<div class="c-sec"><div class="c-title">' + esc(strip(s.title)) + '</div>'
        + (s.terms.length ? '<div class="c-terms"><b>Key terms:</b> ' + s.terms.map(esc).join(', ') + '</div>' : '')
        + (must.length ? '<ul>' + must.map(t => '<li>' + esc(strip(t)) + '</li>').join('') + '</ul>' : '')
        + '</div>';
    }).join('');
    return '<div class="part">' + head(d, 'Cheat sheet') + '<div class="c-grid">' + body + '</div></div>';
  }

  function cardsPart(d) {
    if (!d.cards.length) return '';
    const rows = d.cards.map((c, i) =>
      '<tr><td class="f-q"><span class="f-n">' + (i + 1) + '</span>' + esc(c.q) + '</td>'
      + '<td class="f-a">' + esc(c.a) + '</td></tr>').join('');
    return '<div class="part">' + head(d, 'Fold-over flashcards')
      + '<p class="p-hint">Fold the page down the dotted line. Read the question, say the answer, then flip to check.</p>'
      + '<table class="f-table"><thead><tr><th>Question</th><th>Answer</th></tr></thead><tbody>'
      + rows + '</tbody></table></div>';
  }

  // Diagram questions need the screen (their picture), so not on paper
  function questionsFor(d) {
    const t = d.test.filter(q => !q.diagram);
    return t.length ? t : d.notesQs;
  }

  function testPart(d) {
    const qs = questionsFor(d);
    if (!qs.length) return '';
    const body = qs.map((q, i) => {
      let ans = '';
      if (q.type === 'mc' && q.choices) {
        ans = '<ul class="t-choices">' + q.choices.map((c, j) =>
          '<li><span class="t-bubble">' + String.fromCharCode(65 + j) + '</span>' + esc(c) + '</li>').join('') + '</ul>';
      } else if (q.type === 'tf') {
        ans = '<div class="t-tf"><span class="t-bubble">T</span> True &nbsp;&nbsp;&nbsp; <span class="t-bubble">F</span> False</div>';
      } else {
        ans = '<div class="t-lines"><div></div><div></div><div></div><div></div></div>';
      }
      return '<div class="t-q"><div class="t-text"><b>' + (i + 1) + '.</b> ' + esc(strip(q.question)) + '</div>' + ans + '</div>';
    }).join('');
    return '<div class="part">' + head(d, 'Practice test')
      + '<div class="t-name">Name ____________________________ &nbsp;&nbsp; Score ______ / ' + qs.length + '</div>'
      + body + '</div>';
  }

  function keyPart(d) {
    const qs = questionsFor(d);
    if (!qs.length) return '';
    const items = qs.map(q => {
      let a;
      if (q.type === 'mc' && q.choices) a = String.fromCharCode(65 + q.correct_index) + '. ' + q.choices[q.correct_index];
      else if (q.type === 'tf') a = q.correct_answer ? 'True' : 'False';
      else a = q.model_answer || q.answer || '';
      const why = q.explanation ? ' <span class="k-why">' + esc(q.explanation) + '</span>' : '';
      return '<li>' + esc(strip(a)) + why + '</li>';
    }).join('');
    return '<div class="part">' + head(d, 'Answer key') + '<ol class="k-list">' + items + '</ol></div>';
  }

  function head(d, what) {
    return '<header class="p-head"><div class="p-kind">' + esc(what) + '</div>'
      + '<h1>' + esc(d.title) + '</h1>'
      + (d.date ? '<div class="p-date">' + esc(d.date) + '</div>' : '') + '</header>';
  }

  // ── The whole document ────────────────────────────────────────
  function buildHtml(choice) {
    const d = lectureData();
    const parts = [];
    if (choice.notes) parts.push(notesPart(d));
    if (choice.cheat) parts.push(cheatPart(d));
    if (choice.cards) parts.push(cardsPart(d));
    if (choice.test)  parts.push(testPart(d));
    if (choice.key)   parts.push(keyPart(d));
    const body = parts.filter(Boolean).join('');
    const size = choice.big ? 13 : 11;
    const font = choice.easy
      ? "Verdana, Tahoma, 'Segoe UI', sans-serif"
      : "'Segoe UI', Arial, Helvetica, sans-serif";
    return '<!DOCTYPE html><html><head><meta charset="utf-8"><title>' + esc(d.title) + '</title><style>'
      + PRINT_CSS.replace(/__SIZE__/g, size + 'pt').replace(/__FONT__/g, font)
        .replace(/__LS__/g, choice.easy ? '0.03em' : 'normal')
        .replace(/__LH__/g, choice.easy ? '1.75' : '1.5')
      + '</style></head><body class="' + (choice.easy ? 'easy' : '') + '">' + body + '</body></html>';
  }

  const PRINT_CSS = `
    @page { size: Letter; margin: 0.55in 0.6in 0.7in; }
    * { box-sizing: border-box; }
    body { font-family: __FONT__; font-size: __SIZE__; line-height: __LH__; letter-spacing: __LS__;
           color: #111; margin: 0; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
    body.easy em { font-style: normal; }
    .part + .part { break-before: page; }
    .p-head { border-bottom: 2px solid #5B52E0; padding-bottom: 6px; margin-bottom: 14px; }
    .p-kind { font-size: 0.75em; font-weight: 700; letter-spacing: 0.08em; text-transform: uppercase; color: #5B52E0; }
    .p-head h1 { font-size: 1.7em; margin: 2px 0 0; line-height: 1.2; }
    .p-date { font-size: 0.85em; color: #666; }
    .p-hint { font-size: 0.85em; color: #555; font-style: italic; margin: 4px 0 10px; }
    body.easy .p-hint { font-style: normal; }

    .p-notes .nv-section { break-inside: auto; border-top: 1px solid #ddd; padding-top: 6px; margin-top: 10px; }
    .p-notes .nv-section:first-child { border-top: none; margin-top: 0; }
    .p-sec-title { display: flex; align-items: center; gap: 8px; font-size: 1.3em; font-weight: 700; margin: 4px 0 6px; break-after: avoid; }
    .p-sec-title .nv-num { display: inline-flex; width: 1.5em; height: 1.5em; border-radius: 5px; align-items: center; justify-content: center;
                           background: #EEEDFE; color: #5B52E0; font-size: 0.7em; }
    .p-notes ul, .p-notes ol { margin: 2px 0 8px; padding-left: 1.3em; }
    .p-notes li { margin: 2px 0; }
    .p-notes p { margin: 0 0 6px; }
    .nv-img { margin: 8px 0; text-align: center; break-inside: avoid; }
    .nv-img img { max-width: 100%; max-height: 6.5in; border: 1px solid #ddd; border-radius: 4px; }
    .nv-sub { font-size: 1em; margin: 8px 0 3px; break-after: avoid; }
    .nv-know { background: #FFF7E0; border-left: 4px solid #F2B705; padding: 6px 12px 2px; margin: 8px 0; border-radius: 6px; break-inside: avoid; }
    .nv-quiz { background: #F3F2FE; border-left: 4px solid #5B52E0; padding: 6px 12px; margin: 8px 0; border-radius: 6px; break-inside: avoid; }
    .nv-know-label, .nv-quiz-label { font-size: 0.72em; font-weight: 700; letter-spacing: 0.07em; text-transform: uppercase; color: #6b5a00; }
    .nv-quiz-label { color: #5B52E0; }
    .nv-q { font-weight: 600; }
    .nv-quiz .p-hint { margin: 2px 0 0; }
    .p-answers { margin-top: 18px; border-top: 2px solid #5B52E0; padding-top: 8px; break-inside: avoid; }
    .p-answers h3 { margin: 0 0 6px; font-size: 1.1em; }

    .c-grid { columns: 2; column-gap: 0.35in; font-size: 0.85em; line-height: 1.4; }
    .c-sec { break-inside: avoid; margin-bottom: 10px; }
    .c-title { font-weight: 700; font-size: 1.1em; color: #5B52E0; border-bottom: 1px solid #ddd; margin-bottom: 3px; }
    .c-terms { margin-bottom: 3px; }
    .c-sec ul { margin: 0; padding-left: 1.1em; }

    .f-table { width: 100%; border-collapse: collapse; table-layout: fixed; }
    .f-table th { font-size: 0.75em; text-transform: uppercase; letter-spacing: 0.07em; color: #666; text-align: left; padding: 4px 10px; }
    .f-table tr { break-inside: avoid; }
    .f-table td { width: 50%; height: 0.98in; vertical-align: middle; padding: 10px 14px; border-bottom: 1px solid #ccc; }
    .f-table td.f-q { border-right: 2px dashed #999; font-weight: 600; }
    .f-n { display: inline-block; min-width: 1.6em; color: #5B52E0; font-weight: 700; }

    .t-name { margin: 0 0 14px; font-size: 0.95em; }
    .t-q { break-inside: avoid; margin-bottom: 14px; }
    .t-text { margin-bottom: 5px; }
    .t-choices { list-style: none; padding-left: 1.3em; margin: 0; }
    .t-choices li { margin: 3px 0; }
    .t-bubble { display: inline-flex; width: 1.4em; height: 1.4em; border: 1.5px solid #555; border-radius: 50%;
                align-items: center; justify-content: center; font-size: 0.75em; margin-right: 8px; }
    .t-tf { padding-left: 1.3em; }
    .t-lines div { border-bottom: 1px solid #bbb; height: 0.32in; margin-left: 1.3em; }

    .k-list li { margin: 4px 0; }
    .k-why { color: #555; font-size: 0.9em; }
  `;

  // ── The picker box ────────────────────────────────────────────
  function openPrintPack() {
    const d = lectureData();
    const imagesReady = loadImages(d.notes);
    const hasTest = questionsFor(d).length > 0;
    const opts = [
      ['notes', 'Study notes', 'Formatted notes with Know this cold boxes', !!d.notes.trim(), true],
      ['cheat', 'Cheat sheet', 'One page of key terms and must-knows', !!d.notes.trim(), true],
      ['cards', 'Fold-over flashcards', d.cards.length + ' cards, fold the page in half', d.cards.length > 0, false],
      ['test',  'Practice test', hasTest ? 'Questions with space to write' : 'Open the Practice Test tab first', hasTest, false],
      ['key',   'Answer key', 'On its own last page', hasTest, false],
    ];
    let box = document.getElementById('printPackModal');
    if (!box) {
      box = document.createElement('div');
      box.id = 'printPackModal';
      document.body.appendChild(box);
    }
    box.innerHTML =
      '<div class="pp-card" role="dialog" aria-label="Print or save as PDF">'
      + '<div class="pp-title">Print or save as PDF</div>'
      + '<div class="pp-sub">Pick what goes in your study pack.</div>'
      + opts.map(([k, label, hint, ok, on]) =>
          '<label class="pp-row' + (ok ? '' : ' is-off') + '"><input type="checkbox" data-k="' + k + '"'
          + (ok && on ? ' checked' : '') + (ok ? '' : ' disabled') + '>'
          + '<span><b>' + label + '</b><small>' + esc(hint) + '</small></span></label>').join('')
      + '<div class="pp-sep"></div>'
      + '<label class="pp-row"><input type="checkbox" data-k="big"><span><b>Bigger text</b></span></label>'
      + '<label class="pp-row"><input type="checkbox" data-k="easy"><span><b>Easy-to-read font</b><small>Wider spacing, no italics</small></span></label>'
      + '<div class="pp-btns">'
      + '<button type="button" class="pp-cancel">Cancel</button>'
      + '<button type="button" class="pp-print">Print</button>'
      + '<button type="button" class="pp-pdf">Save as PDF</button>'
      + '</div><div class="pp-msg"></div></div>';
    box.style.display = 'flex';

    const choice = () => {
      const c = {};
      box.querySelectorAll('input[data-k]').forEach(i => { c[i.dataset.k] = i.checked; });
      return c;
    };
    const msg = t => { box.querySelector('.pp-msg').textContent = t || ''; };
    const close = () => { box.style.display = 'none'; };
    const ready = () => {
      const c = choice();
      if (!['notes', 'cheat', 'cards', 'test', 'key'].some(k => c[k])) { msg('Tick at least one thing to print.'); return null; }
      return c;
    };

    box.onclick = e => { if (e.target === box) close(); };
    box.querySelector('.pp-cancel').onclick = close;
    box.querySelector('.pp-pdf').onclick = async () => {
      const c = ready(); if (!c) return;
      await imagesReady;
      const html = buildHtml(c);
      if (window.qnDesktop && window.qnDesktop.savePdf) {
        msg('Making your PDF...');
        const r = await window.qnDesktop.savePdf(html, d.title + ' - study pack');
        if (r && r.ok) { close(); if (window.flashSaved) flashSaved('PDF saved'); }
        else msg(r && r.canceled ? '' : 'Could not save the PDF. ' + ((r && r.error) || ''));
      } else {
        browserPrint(html);
        msg('In the print box, choose "Save as PDF" or "Microsoft Print to PDF".');
      }
    };
    box.querySelector('.pp-print').onclick = async () => {
      const c = ready(); if (!c) return;
      await imagesReady;
      const html = buildHtml(c);
      if (window.qnDesktop && window.qnDesktop.printHtml) {
        close();
        const r = await window.qnDesktop.printHtml(html);
        if (r && !r.ok && r.error && r.error !== 'cancelled' && window.flashSaved) flashSaved('Could not print: ' + r.error, true);
      } else {
        browserPrint(html);
      }
    };
  }

  // Plain-browser fallback (e.g. testing with python app.py)
  function browserPrint(html) {
    let f = document.getElementById('printPackFrame');
    if (f) f.remove();
    f = document.createElement('iframe');
    f.id = 'printPackFrame';
    f.style.cssText = 'position:fixed;width:0;height:0;border:0;right:0;bottom:0;';
    f.setAttribute('sandbox', 'allow-modals allow-same-origin');
    document.body.appendChild(f);
    f.srcdoc = html;
    f.onload = () => { try { f.contentWindow.focus(); f.contentWindow.print(); } catch (e) {} };
  }

  window.openPrintPack = openPrintPack;
  window._buildPrintHtml = buildHtml;   // for tests
})();
