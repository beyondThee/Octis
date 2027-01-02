/*
 * notes_edit.js
 * =============
 * The "Edit notes" mode of the Notes tab.
 *
 * The notes are shown as a list of lines. Click any line to change it.
 *   - Enter            new line below (a bullet stays a bullet)
 *   - Backspace        on an empty line deletes it
 *   - Tab / Shift+Tab  move a bullet in or out
 *   - Ctrl+B           bold
 *   - Paste or drag    pictures in (saved in the lecture's folder on this PC)
 *   - Type "- " or "## " at the start of a line to make a bullet or heading
 *
 * Saving turns the lines back into the same markdown text the AI writes
 * (## headings, - bullets, **bold**), so every other part of the app
 * (Jump to, Weak Spots, Print, sharing, tests) keeps working as before.
 *
 * window.qnNotesEditor.open(el, { text, folder, onSaved(notes), onClose() })
 */
(function () {
  'use strict';

  const IMG_RE = /^\s*!\[([^\]\n]*)\]\(images\/([a-f0-9]{32}\.(?:png|jpg|gif|webp))\)\s*$/;
  const BULLET_RE = /^(\s*)([-*•+]|\d+[.)])\s+(.*)$/;
  const MAX_DEPTH = 3;

  function esc(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;')
      .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  // ── Markdown <-> what you see in a line ─────────────────────
  function mdToHtml(s) {
    return esc(s)
      .replace(/`([^`]+)`/g, '<code>$1</code>')
      .replace(/\*\*([^*]+?)\*\*/g, '<b>$1</b>')
      .replace(/__([^_]+?)__/g, '<b>$1</b>')
      .replace(/(^|[\s(])\*([^*\s][^*]*?)\*(?=[\s).,;:!?]|$)/g, '$1<i>$2</i>');
  }

  // Only bold, italic and code survive. Everything else becomes plain text.
  function htmlToMd(node) {
    let out = '';
    node.childNodes.forEach(n => {
      if (n.nodeType === 3) { out += n.nodeValue; return; }
      if (n.nodeType !== 1) return;
      const tag = n.tagName;
      if (tag === 'BR') { out += ' '; return; }
      const inner = htmlToMd(n);
      const weight = (n.style && n.style.fontWeight) || '';
      if (tag === 'B' || tag === 'STRONG' || weight === 'bold' || +weight >= 600) {
        out += inner.trim() ? wrap(inner, '**') : inner;
      } else if (tag === 'I' || tag === 'EM') {
        out += inner.trim() ? wrap(inner, '*') : inner;
      } else if (tag === 'CODE') {
        out += inner ? '`' + inner.replace(/`/g, '') + '`' : '';
      } else if (tag === 'DIV' || tag === 'P') {
        out += ' ' + inner + ' ';
      } else {
        out += inner;
      }
    });
    return out;
  }
  // "**word **" is not bold in markdown: keep the spaces outside the marks
  function wrap(s, mark) {
    const m = s.match(/^(\s*)([\s\S]*?)(\s*)$/);
    return m[1] + mark + m[2].replace(/\*\*/g, '') + mark + m[3];
  }
  function cleanText(s) {
    return s.replace(/\u00A0/g, ' ').replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim()
      .replace(/\*\*\s*\*\*/g, '');
  }

  // ── Notes text -> lines ─────────────────────────────────────
  function toRows(text) {
    const headingOf = window.qnNotesHeadingOf || (() => null);
    const rows = [];
    let prevPlain = false;          // last line was a plain paragraph line
    for (const raw of String(text || '').replace(/\r\n?/g, '\n').split('\n')) {
      const line = raw.replace(/\t/g, '    ');
      if (!line.trim()) { prevPlain = false; continue; }
      if (/^\s*([-*_])\s*\1\s*\1[\s\1]*$/.test(line)) { prevPlain = false; continue; }   // --- divider
      const im = line.match(IMG_RE);
      if (im) { rows.push({ kind: 'img', alt: im[1], name: im[2] }); prevPlain = false; continue; }
      const h = headingOf(line);
      if (h) { rows.push({ kind: 'h', level: h.level, text: h.text }); prevPlain = false; continue; }
      const b = line.match(BULLET_RE);
      if (b) {
        rows.push({ kind: 'li', depth: Math.min(MAX_DEPTH, Math.floor(b[1].length / 2)),
                    ordered: /\d/.test(b[2]), text: b[3] });
        prevPlain = false;
        continue;
      }
      const last = rows[rows.length - 1];
      if (last && last.kind === 'li' && /^\s{2,}/.test(line)) { last.text += ' ' + line.trim(); continue; }
      if (prevPlain && last && last.kind === 'p') { last.text += ' ' + line.trim(); continue; }
      rows.push({ kind: 'p', text: line.trim() });
      prevPlain = true;
    }
    return rows;
  }

  // ── Lines -> notes text ─────────────────────────────────────
  function toText(rows) {
    const out = [];
    const counters = [];
    let prev = null;
    const blank = () => { if (out.length && out[out.length - 1] !== '') out.push(''); };
    for (const r of rows) {
      if (r.kind === 'img') {
        blank(); out.push('![' + (r.alt || 'picture').replace(/[\[\]\n]/g, '') + '](images/' + r.name + ')'); out.push('');
      } else {
        const t = r.text;
        if (!t) continue;
        if (r.kind === 'h') {
          blank(); out.push('#'.repeat(Math.max(1, Math.min(6, r.level || 2))) + ' ' + t.replace(/^#+\s*/, '')); out.push('');
        } else if (r.kind === 'li') {
          if (prev !== 'li') { blank(); counters.length = 0; }
          counters.length = r.depth + 1;
          counters[r.depth] = (counters[r.depth] || 0) + 1;
          out.push('  '.repeat(r.depth) + (r.ordered ? counters[r.depth] + '. ' : '- ') + t);
        } else {
          blank();
          // A practice question keeps its answer on the next line
          const qa = t.match(/^(Q[:.]\s*.+?)\s+(A[:.]\s*.+)$/);
          if (qa) { out.push(qa[1]); out.push(qa[2]); }
          else out.push(t);
          out.push('');
        }
      }
      prev = r.kind;
    }
    return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  }

  // ── Pictures ────────────────────────────────────────────────
  // Big photos are shrunk first so a phone snap doesn't fill the disk
  function shrink(file) {
    return new Promise(resolve => {
      if (file.type === 'image/gif' || file.size < 3 * 1024 * 1024) { resolve(file); return; }
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        URL.revokeObjectURL(url);
        const max = 2400;
        const k = Math.min(1, max / Math.max(img.naturalWidth, img.naturalHeight));
        const c = document.createElement('canvas');
        c.width = Math.round(img.naturalWidth * k);
        c.height = Math.round(img.naturalHeight * k);
        const g = c.getContext('2d');
        g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height);
        g.drawImage(img, 0, 0, c.width, c.height);
        c.toBlob(b => resolve(b && b.size < file.size ? b : file), 'image/jpeg', 0.88);
      };
      img.onerror = () => { URL.revokeObjectURL(url); resolve(file); };
      img.src = url;
    });
  }

  async function upload(file, folder) {
    const small = await shrink(file);
    const fd = new FormData();
    fd.append('folder', folder);
    fd.append('file', small, file.name || 'picture');
    let res, data = {};
    try {
      res = await fetch('/api/notes/image', { method: 'POST', body: fd });
      data = await res.json().catch(() => ({}));
    } catch (e) {
      throw new Error('Quick Notes is not responding. Try again.');
    }
    if (!res.ok || !data.name) throw new Error(data.error || 'Could not add that picture.');
    return data.name;
  }

  function imageFiles(list) {
    return [...(list || [])].filter(f => f && /^image\//.test(f.type));
  }

  // ── Caret helpers ───────────────────────────────────────────
  function caretOffsets(el) {
    const sel = window.getSelection();
    if (!sel.rangeCount || !el.contains(sel.anchorNode)) return null;
    const r = sel.getRangeAt(0);
    const pre = document.createRange();
    pre.selectNodeContents(el);
    pre.setEnd(r.startContainer, r.startOffset);
    const start = pre.toString().length;
    const post = document.createRange();
    post.selectNodeContents(el);
    post.setStart(r.endContainer, r.endOffset);
    return { start, atStart: start === 0 && r.collapsed, atEnd: post.toString().length === 0 && r.collapsed };
  }

  function placeCaret(el, atEnd) {
    el.focus();
    const r = document.createRange();
    r.selectNodeContents(el);
    r.collapse(!atEnd);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(r);
  }

  // Is the caret on the first / last visual line of the element?
  function onEdgeLine(el, top) {
    const sel = window.getSelection();
    if (!sel.rangeCount) return true;
    const r = sel.getRangeAt(0).cloneRange();
    r.collapse(true);
    let rect = r.getClientRects()[0];
    if (!rect) return true;
    const box = el.getBoundingClientRect();
    const lh = parseFloat(getComputedStyle(el).lineHeight) || 22;
    return top ? rect.top - box.top < lh * 0.9 : box.bottom - rect.bottom < lh * 0.9;
  }

  // ── The editor ──────────────────────────────────────────────
  let current = null;

  function open(el, opts) {
    if (current) return current;
    opts = opts || {};
    const folder = opts.folder || '';
    const startText = toText(toRows(opts.text || ''));
    let lastRow = null;

    el._nvEditing = true;
    el.innerHTML = '';
    el.classList.add('notes-view');

    const wrapEl = document.createElement('div');
    wrapEl.className = 'ne-wrap';
    wrapEl.innerHTML =
        '<div class="ne-bar">'
      +   '<div class="ne-tools">'
      +     '<button type="button" data-act="h" title="Make this line a heading (a new section)">Heading</button>'
      +     '<button type="button" data-act="h2" title="Make this line a smaller heading">Subheading</button>'
      +     '<button type="button" data-act="li" title="Make this line a bullet point">\u2022 Bullet</button>'
      +     '<button type="button" data-act="p" title="Make this line plain text">Text</button>'
      +     '<button type="button" data-act="bold" title="Bold (Ctrl+B)"><b>B</b></button>'
      +     '<button type="button" data-act="pic" title="Add a picture from your computer">\uD83D\uDDBC Add picture</button>'
      +   '</div>'
      +   '<div class="ne-actions">'
      +     '<button type="button" class="ne-cancel">Cancel</button>'
      +     '<button type="button" class="ne-save">Save notes</button>'
      +   '</div>'
      + '</div>'
      + '<div class="ne-tip">Click any line to change it. <b>Enter</b> adds a line. '
      +   '<b>Paste</b> or <b>drag</b> pictures in. Nothing changes until you press <b>Save notes</b>.</div>'
      + '<div class="ne-rows"></div>'
      + '<button type="button" class="ne-add">+ Add a line</button>'
      + '<input type="file" accept="image/png,image/jpeg,image/gif,image/webp" multiple hidden>';
    el.appendChild(wrapEl);
    const rowsEl = wrapEl.querySelector('.ne-rows');
    const fileIn = wrapEl.querySelector('input[type=file]');
    const saveBtn = wrapEl.querySelector('.ne-save');

    // Heading levels: "Heading" = the notes' section level, "Subheading" one below
    const initial = toRows(opts.text || '');
    const hLevels = initial.filter(r => r.kind === 'h').map(r => r.level);
    let topLevel = hLevels.length ? Math.min(...hLevels) : 2;
    if (topLevel === 1 && hLevels.filter(l => l === 1).length === 1 && hLevels.length > 1) {
      topLevel = Math.min(...hLevels.filter(l => l > 1));   // a lone "# Title" is not a section
    }

    // ── One line ──
    function makeRow(r) {
      const row = document.createElement('div');
      row.className = 'ne-row';
      const del = '<button type="button" class="ne-del" title="Delete this line" tabindex="-1">\u00D7</button>';
      if (r.kind === 'img') {
        row.dataset.kind = 'img';
        row.dataset.name = r.name || '';
        row.dataset.alt = r.alt || 'picture';
        row.innerHTML = '<div class="ne-pic"><img alt=""><span class="ne-pic-wait">Adding picture\u2026</span></div>'
          + '<div class="ne-grip" title="Drag to move this picture">\u2807\u2807<span>Drag to move</span></div>' + del;
        const img = row.querySelector('img');
        if (r.name) { img.src = window.qnNotesImageUrl(r.name, folder); row.classList.remove('is-pending'); }
        else row.classList.add('is-pending');
        img.onerror = () => { if (row.dataset.name) row.classList.add('is-missing'); };
        row.tabIndex = 0;
      } else {
        row.innerHTML = '<span class="ne-mark" aria-hidden="true"></span>'
          + '<div class="ne-text" contenteditable="true" spellcheck="true"></div>' + del;
        row.querySelector('.ne-text').innerHTML = mdToHtml(r.text || '');
        setKind(row, r.kind || 'p', r);
      }
      return row;
    }

    function setKind(row, kind, r) {
      r = r || {};
      row.dataset.kind = kind;
      if (kind === 'h') row.dataset.level = r.level || topLevel;
      else delete row.dataset.level;
      if (kind === 'li') {
        row.dataset.depth = r.depth != null ? r.depth : (row.dataset.depth || 0);
        row.dataset.ordered = r.ordered ? '1' : (r.ordered === false ? '' : (row.dataset.ordered || ''));
      } else { delete row.dataset.depth; delete row.dataset.ordered; }
      const big = kind === 'h' && +row.dataset.level <= topLevel;
      row.classList.toggle('is-h1', big);
      row.classList.toggle('is-h2', kind === 'h' && !big);
      const t = row.querySelector('.ne-text');
      if (t) t.setAttribute('data-ph', kind === 'h' ? 'Heading' : 'Type here');
    }

    function rowData(row) {
      const k = row.dataset.kind;
      if (k === 'img') return { kind: 'img', name: row.dataset.name, alt: row.dataset.alt };
      const text = cleanText(htmlToMd(row.querySelector('.ne-text')));
      return { kind: k, text, level: +row.dataset.level || topLevel,
               depth: +row.dataset.depth || 0, ordered: row.dataset.ordered === '1' };
    }

    function serialize() {
      return toText([...rowsEl.children].filter(r => !(r.dataset.kind === 'img' && !r.dataset.name)).map(rowData));
    }

    function textOf(row) { return row && row.querySelector('.ne-text'); }

    function insertAfter(newRow, after) {
      if (after && after.parentNode === rowsEl) after.after(newRow);
      else rowsEl.appendChild(newRow);
      return newRow;
    }

    function addLine(after, kind, r, html) {
      const row = insertAfter(makeRow({ kind: kind || 'p', text: '', ...(r || {}) }), after);
      if (html) textOf(row).innerHTML = html;
      placeCaret(textOf(row), false);
      return row;
    }

    function removeRow(row, focusPrev) {
      const prev = row.previousElementSibling, next = row.nextElementSibling;
      row.remove();
      const go = (focusPrev ? prev || next : next || prev);
      if (go && textOf(go)) placeCaret(textOf(go), focusPrev && go === prev);
      else if (go) go.focus();
      if (!rowsEl.children.length) addLine(null, 'p');
    }

    // ── Pictures ──
    async function addPictures(files, after) {
      files = imageFiles(files);
      if (!files.length) return;
      let at = after;
      const jobs = files.map(file => {
        const row = insertAfter(makeRow({ kind: 'img' }), at);
        at = row;
        return upload(file, folder).then(name => {
          if (!row.isConnected) return;
          row.dataset.name = name;
          row.classList.remove('is-pending');
          row.querySelector('img').src = window.qnNotesImageUrl(name, folder);
        }).catch(err => {
          row.remove();
          if (window.flashSaved) flashSaved(err.message || 'Could not add that picture.', true, 4000);
          else alert(err.message);
        });
      });
      // A line to keep typing on after the last picture
      if (!at.nextElementSibling) addLine(at, 'p');
      await Promise.all(jobs);
    }

    // ── Start: fill the lines ──
    (initial.length ? initial : [{ kind: 'p', text: '' }]).forEach(r => rowsEl.appendChild(makeRow(r)));

    // ── Toolbar ──
    wrapEl.querySelector('.ne-tools').addEventListener('mousedown', e => {
      if (e.target.closest('button')) e.preventDefault();      // keep the caret where it is
    });
    wrapEl.querySelector('.ne-tools').addEventListener('click', e => {
      const btn = e.target.closest('button');
      if (!btn) return;
      const act = btn.dataset.act;
      const row = lastRow && lastRow.isConnected ? lastRow : null;
      if (act === 'pic') { fileIn.click(); return; }
      if (act === 'bold') { if (row && textOf(row)) { textOf(row).focus(); document.execCommand('bold'); } return; }
      if (!row || row.dataset.kind === 'img') {
        if (window.flashSaved) flashSaved('Click a line first, then pick what it should be.', true, 2500);
        return;
      }
      if (act === 'h') setKind(row, 'h', { level: topLevel });
      else if (act === 'h2') setKind(row, 'h', { level: topLevel + 1 });
      else if (act === 'li') setKind(row, 'li', { depth: 0 });
      else setKind(row, 'p');
      placeCaret(textOf(row), true);
    });
    fileIn.addEventListener('change', () => {
      const files = [...fileIn.files];
      fileIn.value = '';
      addPictures(files, lastRow && lastRow.isConnected ? lastRow : rowsEl.lastElementChild);
    });
    wrapEl.querySelector('.ne-add').addEventListener('click', () => {
      const last = rowsEl.lastElementChild;
      if (last && textOf(last) && !cleanText(textOf(last).textContent)) { placeCaret(textOf(last), true); return; }
      addLine(last, last && last.dataset.kind === 'li' ? 'li' : 'p',
              last && last.dataset.kind === 'li' ? { depth: +last.dataset.depth, ordered: last.dataset.ordered === '1' } : null);
    });

    // ── Drag a picture to a new spot (grab the picture or its handle) ──
    // Pointer events, not HTML drag-and-drop: works the same with a mouse,
    // a touchpad or a touch screen, and never fights with dropping files.
    let drag = null;
    rowsEl.addEventListener('pointerdown', e => {
      if (e.button !== 0) return;
      const row = e.target.closest('.ne-row[data-kind="img"]');
      if (!row || e.target.closest('.ne-del') || row.classList.contains('is-pending')) return;
      if (!e.target.closest('.ne-grip, .ne-pic')) return;
      e.preventDefault();
      drag = { row, startY: e.clientY, moved: false, line: null, before: undefined, id: e.pointerId };
      try { rowsEl.setPointerCapture(e.pointerId); } catch (_) {}
    });
    // The box that actually scrolls (the app scrolls a panel, not the window)
    function scroller() {
      for (let n = rowsEl.parentElement; n && n !== document.body; n = n.parentElement) {
        const o = getComputedStyle(n).overflowY;
        if ((o === 'auto' || o === 'scroll') && n.scrollHeight > n.clientHeight) return n;
      }
      return document.scrollingElement || document.documentElement;
    }
    // Keep scrolling while the pointer rests near the top or bottom edge
    let edgeTimer = null, lastY = 0;
    function edgeScroll() {
      if (!drag || !drag.moved) { edgeTimer = null; return; }
      // Edges of the box the notes scroll in (not the whole screen)
      const sc = scroller();
      const r = sc === document.scrollingElement || sc === document.documentElement
        ? { top: 0, bottom: window.innerHeight } : sc.getBoundingClientRect();
      const top = Math.max(r.top, 0), bottom = Math.min(r.bottom, window.innerHeight);
      const edge = Math.min(70, (bottom - top) / 4);
      let dy = 0;
      if (lastY < top + edge) dy = -Math.ceil((top + edge - lastY) / 4);
      else if (lastY > bottom - edge) dy = Math.ceil((lastY - (bottom - edge)) / 4);
      if (dy) {
        sc.scrollBy(0, Math.max(-40, Math.min(40, dy)));
        const before = dropSpot(lastY);
        if (before !== drag.before) { drag.before = before; if (before) before.before(drag.line); else rowsEl.appendChild(drag.line); }
      }
      edgeTimer = requestAnimationFrame(edgeScroll);
    }
    function dropSpot(y) {
      // The row the picture would go in front of (null = the very end)
      const rows = [...rowsEl.children].filter(r => r !== drag.row && r.classList.contains('ne-row'));
      for (const r of rows) {
        const b = r.getBoundingClientRect();
        if (y < b.top + b.height / 2) return r;
      }
      return null;
    }
    rowsEl.addEventListener('pointermove', e => {
      if (!drag || e.pointerId !== drag.id) return;
      if (!drag.moved && Math.abs(e.clientY - drag.startY) < 5) return;
      if (!drag.moved) {
        drag.moved = true;
        drag.row.classList.add('is-dragging');
        wrapEl.classList.add('is-moving');
        drag.line = document.createElement('div');
        drag.line.className = 'ne-drop-line';
      }
      // Scroll while dragging near the top or bottom of the window
      lastY = e.clientY;
      if (!edgeTimer) edgeTimer = requestAnimationFrame(edgeScroll);
      const before = dropSpot(e.clientY);
      if (before !== drag.before) {
        drag.before = before;
        if (before) before.before(drag.line); else rowsEl.appendChild(drag.line);
      }
    });
    function endDrag(e, cancel) {
      if (!drag || (e && e.pointerId !== drag.id)) return;
      const d = drag;
      drag = null;
      try { rowsEl.releasePointerCapture(d.id); } catch (_) {}
      d.row.classList.remove('is-dragging');
      wrapEl.classList.remove('is-moving');
      if (d.line) d.line.remove();
      if (!d.moved || cancel) return;
      if (d.before) d.before.before(d.row); else rowsEl.appendChild(d.row);
      d.row.focus({ preventScroll: true });
      d.row.classList.add('is-moved');
      setTimeout(() => d.row.classList.remove('is-moved'), 700);
    }
    rowsEl.addEventListener('pointerup', e => endDrag(e, false));
    rowsEl.addEventListener('pointercancel', e => endDrag(e, true));
    wrapEl.addEventListener('keydown', e => { if (e.key === 'Escape' && drag) { e.stopPropagation(); endDrag(null, true); } }, true);
    // Keyboard: a focused picture moves with Alt+Up / Alt+Down
    rowsEl.addEventListener('keydown', e => {
      const row = e.target.closest && e.target.closest('.ne-row[data-kind="img"]');
      if (!row || e.target !== row || !e.altKey || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return;
      e.preventDefault();
      if (e.key === 'ArrowUp' && row.previousElementSibling) row.previousElementSibling.before(row);
      if (e.key === 'ArrowDown' && row.nextElementSibling) row.nextElementSibling.after(row);
      row.focus();
      row.scrollIntoView({ block: 'nearest' });
    });

    // ── Clicks inside the lines ──
    rowsEl.addEventListener('click', e => {
      const del = e.target.closest('.ne-del');
      if (del) { removeRow(del.closest('.ne-row'), true); return; }
      const row = e.target.closest('.ne-row');
      if (row && textOf(row) && !e.target.closest('.ne-text')) placeCaret(textOf(row), true);
    });
    rowsEl.addEventListener('focusin', e => {
      const row = e.target.closest('.ne-row');
      if (!row) return;
      lastRow = row;
      rowsEl.querySelectorAll('.ne-row.is-focus').forEach(r => r.classList.remove('is-focus'));
      row.classList.add('is-focus');
    });

    // Type "- " / "1. " / "## " at the start of a line
    rowsEl.addEventListener('input', e => {
      const t = e.target.closest('.ne-text');
      if (!t) return;
      const row = t.closest('.ne-row');
      const raw = t.textContent.replace(/\u00A0/g, ' ');
      let m;
      if (row.dataset.kind !== 'li' && (m = raw.match(/^([-*•]|1[.)]) (.*)$/))) {
        setKind(row, 'li', { depth: 0, ordered: m[1][0] === '1' });
        t.textContent = m[2]; placeCaret(t, true);
      } else if ((m = raw.match(/^(#{1,3}) (.*)$/))) {
        setKind(row, 'h', { level: m[1].length >= 3 ? topLevel + 1 : topLevel });
        t.textContent = m[2]; placeCaret(t, true);
      }
    });

    // ── Keys ──
    rowsEl.addEventListener('keydown', e => {
      const row = e.target.closest('.ne-row');
      if (!row) return;
      const t = textOf(row);

      // A picture line: Delete/Backspace removes it, Enter adds a line below
      if (row.dataset.kind === 'img' && e.target === row) {
        if (e.key === 'Backspace' || e.key === 'Delete') { e.preventDefault(); removeRow(row, true); }
        else if (e.key === 'Enter') { e.preventDefault(); addLine(row, 'p'); }
        else if (e.key === 'ArrowUp' && row.previousElementSibling) { e.preventDefault(); focusRow(row.previousElementSibling, true); }
        else if (e.key === 'ArrowDown' && row.nextElementSibling) { e.preventDefault(); focusRow(row.nextElementSibling, false); }
        return;
      }
      if (!t || !t.contains(e.target)) return;
      const pos = caretOffsets(t);

      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey) {
        const k = e.key.toLowerCase();
        if (k === 'b') { e.preventDefault(); document.execCommand('bold'); return; }
        if (k === 'i') { e.preventDefault(); document.execCommand('italic'); return; }
        if (k === 'u') { e.preventDefault(); return; }          // underline has no markdown
        if (k === 's') { e.preventDefault(); save(); return; }
      }

      if (e.key === 'Enter') {
        e.preventDefault();
        if (e.isComposing) return;
        const empty = !cleanText(t.textContent);
        // Enter on an empty bullet ends the list, like in Word
        if (empty && row.dataset.kind === 'li') { setKind(row, 'p'); return; }
        // Split the line at the caret
        const sel = window.getSelection();
        let rest = null;
        if (sel.rangeCount && t.contains(sel.anchorNode)) {
          const r = sel.getRangeAt(0);
          r.deleteContents();
          const tail = document.createRange();
          tail.setStart(r.startContainer, r.startOffset);
          tail.setEnd(t, t.childNodes.length);
          rest = tail.extractContents();
        }
        const kind = row.dataset.kind === 'li' ? 'li' : 'p';
        const nr = addLine(row, kind, kind === 'li'
          ? { depth: +row.dataset.depth, ordered: row.dataset.ordered === '1' } : null);
        if (rest && rest.textContent.length) { textOf(nr).appendChild(rest); placeCaret(textOf(nr), false); }
        return;
      }

      if (e.key === 'Backspace' && pos && pos.atStart) {
        e.preventDefault();
        if (row.dataset.kind === 'li' && +row.dataset.depth > 0) { setKind(row, 'li', { depth: +row.dataset.depth - 1 }); return; }
        if (!cleanText(t.textContent)) { removeRow(row, true); return; }
        if (row.dataset.kind !== 'p') { setKind(row, 'p'); return; }
        const prev = row.previousElementSibling;
        if (prev && textOf(prev)) {
          const pt = textOf(prev);
          const at = pt.textContent.length;
          while (t.firstChild) pt.appendChild(t.firstChild);
          row.remove();
          setCaretAt(pt, at);
        } else if (prev && prev.dataset.kind === 'img') {
          prev.focus();
        }
        return;
      }

      if (e.key === 'Delete' && pos && pos.atEnd) {
        const next = row.nextElementSibling;
        if (next && textOf(next)) {
          e.preventDefault();
          const at = t.textContent.length;
          const nt = textOf(next);
          while (nt.firstChild) t.appendChild(nt.firstChild);
          next.remove();
          setCaretAt(t, at);
        }
        return;
      }

      if (e.key === 'Tab') {
        e.preventDefault();
        if (row.dataset.kind === 'li') {
          const d = +row.dataset.depth + (e.shiftKey ? -1 : 1);
          if (d < 0) setKind(row, 'p');
          else setKind(row, 'li', { depth: Math.min(MAX_DEPTH, d) });
        } else if (!e.shiftKey && row.dataset.kind === 'p') {
          setKind(row, 'li', { depth: 0 });
        }
        return;
      }

      if (e.key === 'ArrowUp' && onEdgeLine(t, true) && row.previousElementSibling) {
        e.preventDefault(); focusRow(row.previousElementSibling, true);
      } else if (e.key === 'ArrowDown' && onEdgeLine(t, false) && row.nextElementSibling) {
        e.preventDefault(); focusRow(row.nextElementSibling, false);
      }
    });

    function focusRow(row, atEnd) {
      if (textOf(row)) placeCaret(textOf(row), atEnd); else row.focus();
    }

    function setCaretAt(el, chars) {
      el.focus();
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      let n, left = chars;
      while ((n = walker.nextNode())) {
        if (n.nodeValue.length >= left) {
          const r = document.createRange();
          r.setStart(n, left); r.collapse(true);
          const sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(r);
          return;
        }
        left -= n.nodeValue.length;
      }
      placeCaret(el, true);
    }

    // ── Paste: pictures become picture lines, text comes in plain ──
    rowsEl.addEventListener('paste', e => {
      const row = e.target.closest('.ne-row');
      const cd = e.clipboardData;
      if (!cd) return;
      const files = imageFiles(cd.files && cd.files.length ? cd.files
        : [...(cd.items || [])].filter(i => i.kind === 'file').map(i => i.getAsFile()));
      if (files.length) { e.preventDefault(); addPictures(files, row || rowsEl.lastElementChild); return; }
      const text = cd.getData('text/plain');
      e.preventDefault();
      if (!text) return;
      const lines = text.replace(/\r\n?/g, '\n').split('\n');
      const t = textOf(row);
      if (lines.length === 1 || !t) {
        if (t) document.execCommand('insertText', false, lines.join(' '));
        return;
      }
      // Several lines: the first goes where the caret is, the rest become new lines
      document.execCommand('insertText', false, lines[0]);
      let at = row;
      toRows(lines.slice(1).join('\n')).forEach(r => {
        if (r.kind === 'img') return;              // a picture line from text has no file here
        at = insertAfter(makeRow(r), at);
      });
      if (textOf(at)) placeCaret(textOf(at), true);
    });

    // ── Drag pictures in ──
    const hasFiles = e => [...((e.dataTransfer && e.dataTransfer.types) || [])].includes('Files');
    wrapEl.addEventListener('dragover', e => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
      wrapEl.classList.add('is-drop');
    });
    wrapEl.addEventListener('dragleave', e => { if (!wrapEl.contains(e.relatedTarget)) wrapEl.classList.remove('is-drop'); });
    wrapEl.addEventListener('drop', e => {
      wrapEl.classList.remove('is-drop');
      if (!hasFiles(e)) return;
      e.preventDefault();
      const files = imageFiles(e.dataTransfer.files);
      if (!files.length) {
        if (window.flashSaved) flashSaved('Only pictures can be dropped here (PNG, JPG, GIF or WEBP).', true, 3500);
        return;
      }
      let row = e.target.closest && e.target.closest('.ne-row');
      if (!row) {
        // Dropped between lines: the line just above the drop point
        row = [...rowsEl.children].filter(r => r.getBoundingClientRect().top < e.clientY).pop()
              || null;
      }
      addPictures(files, row || rowsEl.lastElementChild);
    });

    // ── Save / cancel ──
    let saving = false;
    async function save() {
      if (saving) return;
      if (rowsEl.querySelector('.ne-row.is-pending')) {
        if (window.flashSaved) flashSaved('Wait a second, a picture is still being added.', true, 2500);
        return;
      }
      const notes = serialize();
      if (!notes.trim()) {
        if (!confirm('Your notes are empty. Save empty notes?')) return;
      }
      saving = true;
      saveBtn.disabled = true;
      saveBtn.textContent = 'Saving\u2026';
      try {
        const res = await fetch('/api/notes/save', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ folder, notes }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.ok) throw new Error(data.error || 'Could not save your notes.');
        close();
        if (opts.onSaved) opts.onSaved(data.notes);
        if (window.flashSaved) flashSaved('Notes saved');
      } catch (err) {
        saving = false;
        saveBtn.disabled = false;
        saveBtn.textContent = 'Save notes';
        const msg = /fetch|network/i.test(String(err.message)) ? 'Quick Notes is not responding. Your changes are still here, try Save again.' : err.message;
        if (window.flashSaved) flashSaved(msg, true, 5000); else alert(msg);
      }
    }
    saveBtn.addEventListener('click', save);
    wrapEl.querySelector('.ne-cancel').addEventListener('click', () => {
      if (isDirty() && !confirm('Throw away your changes to these notes?')) return;
      close();
      if (opts.onClose) opts.onClose();
    });

    function isDirty() { return serialize() !== startText; }

    function close() {
      el._nvEditing = false;
      current = null;
      el.classList.remove('is-editing');
      wrapEl.remove();
    }

    el.classList.add('is-editing');
    // A picture that is already saved (e.g. a slide): add it at the end
    function addImage(name) {
      const row = insertAfter(makeRow({ kind: 'img', name, alt: 'slide' }), rowsEl.lastElementChild);
      if (!row.nextElementSibling) addLine(row, 'p');
      row.focus();
      row.scrollIntoView({ block: 'center' });
    }
    current = { isDirty, close, save, serialize, el, addImage,
                addPictures: files => addPictures(files, rowsEl.lastElementChild) };
    // Start typing at the top
    const first = rowsEl.querySelector('.ne-text');
    if (first) { first.focus(); el.scrollTop = 0; }
    return current;
  }

  window.qnNotesEditor = {
    open,
    isOpen: () => !!current,
    isDirty: () => !!(current && current.isDirty()),
    addPictures: files => current && current.addPictures(files),
    addImage: name => current && current.addImage(name),
    shrink,
    close: () => { if (current) current.close(); },
    // for tests
    _toRows: toRows,
    _toText: toText,
    _htmlToMd: node => cleanText(htmlToMd(node)),
  };
})();
