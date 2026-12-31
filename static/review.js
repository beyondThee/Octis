/*
 * review.js
 * =========
 * Spaced review of missed questions, saved between sessions
 * (store.py review_* + app.py /api/review*).
 *
 * How a missed question moves along:
 *   1. Missed (test, flashcards, Weak Spots)  -> "Try again": the SAME question
 *   2. Got it right again                      -> tomorrow: a NEW question on the same idea
 *   3. New version right                       -> 3 days later: another new version
 *   4. New versions right on 2 different days  -> mastered, drops off the list
 *
 * Shown in the Notes tab (a "Review this" box at the top of the topic it
 * belongs to) and as a "Due today" card on the home screen.
 */
(function () {
  'use strict';

  const esc = s => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const strip = s => String(s || '').replace(/\*\*|__|`/g, '').replace(/<[^>]+>/g, '');

  function folder() {
    const e = window._currentResultsEntry || {};
    return e.folder || '';
  }

  async function post(url, body) {
    const r = await fetch(url, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    return r.json();
  }

  // Only the fields a question needs, so nothing odd gets saved
  function pick(q) {
    const out = { type: q.type || 'open', question: strip(q.question) };
    ['choices', 'correct_index', 'correct_answer', 'explanation', 'model_answer', 'answer']
      .forEach(k => { if (q[k] !== undefined) out[k] = q[k]; });
    return out;
  }

  function answerOf(q) {
    if (!q) return '';
    if (q.type === 'mc' && q.choices) return q.choices[q.correct_index] || '';
    if (q.type === 'tf') return (q.correct_answer ? 'True' : 'False') + (q.explanation ? '. ' + q.explanation : '');
    return q.model_answer || q.answer || '';
  }

  // ── Recording answers from anywhere in the app ───────────────
  let refreshTimer = null;
  function record(q, correct, kind, key) {
    const f = folder();
    if (!f || !q || !q.question) return Promise.resolve(null);
    const p = post('/api/review/answer', {
      folder: f, key: key || strip(q.question), question: pick(q),
      correct: !!correct, kind: kind || 'other',
    }).catch(() => null);
    // Keep the Notes tab up to date if it is open
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => {
      const notes = document.getElementById('tab-notes');
      if (notes && notes.classList.contains('active')) refresh();
    }, 400);
    return p;
  }

  // ── Notes tab ────────────────────────────────────────────────
  let today = new Date().toISOString().slice(0, 10);
  const isDue = it => !it.mastered && it.next_due && it.next_due <= today;

  function fmtDay(iso) {
    if (!iso) return '';
    const d = new Date(iso + 'T12:00:00');
    const t = new Date(today + 'T12:00:00');
    const diff = Math.round((d - t) / 86400000);
    if (diff <= 0) return 'today';
    if (diff === 1) return 'tomorrow';
    return d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
  }

  async function refresh() {
    const el = document.getElementById('tab-notes');
    if (!el || typeof window.markWeakSpots !== 'function') return;
    const f = folder();
    if (!f) { window.markWeakSpots(el, []); return; }
    let data;
    try { data = await (await fetch('/api/review?folder=' + encodeURIComponent(f))).json(); }
    catch (e) { return; }
    if (folder() !== f) return;                 // moved to another lecture meanwhile
    if (data.today) today = data.today;
    const open = (data.items || []).filter(it => !it.mastered);
    window.markWeakSpots(el, open.map(it => ({ q: it.key, a: answerOf(it.question), item: it })), {
      renderBox: renderBox,
      tagText: list => {
        const due = list.filter(x => isDue(x.item)).length;
        return 'Review this \u00B7 ' + (due ? due + ' due' : list.length + ' to review');
      },
    });
  }

  function statusOf(it) {
    const wins = (it.win_days || []).length;
    if (it.stage === 1) return { cls: 'now', text: 'Missed. Try it again now.', action: 'retry', label: 'Try again' };
    if (isDue(it)) return {
      cls: 'due', text: 'Due today: answer a new version of this question.' + (wins ? ' (' + wins + ' of 2 done)' : ''),
      action: 'variant', label: it.variant ? 'Answer new question' : 'New question',
    };
    return {
      cls: 'later',
      text: (wins ? wins + ' of 2 new versions right. ' : 'Locked in. ') + 'Next review ' + fmtDay(it.next_due) + '.',
      action: 'peek', label: 'Show answer',
    };
  }

  function renderBox(box, list) {
    const due = list.filter(x => isDue(x.item)).length;
    box.innerHTML = '<div class="nv-missed-label">Review ' + (list.length === 1 ? 'this' : 'these')
      + (due ? ' \u00B7 ' + due + ' due' : '') + '</div><ul></ul>';
    const ul = box.querySelector('ul');
    // Due ones first. Show 5 at a time so a long list isn't a wall.
    const SHOW = 5;
    list = list.slice().sort((a, b) => isDue(b.item) - isDue(a.item));
    list.forEach((entry, n) => {
      const it = entry.item, st = statusOf(it);
      const li = document.createElement('li');
      li.className = 'rv-item rv-' + st.cls;
      li.innerHTML =
        '<div class="nv-missed-q">' + esc(strip(it.key)) + '</div>'
        + '<div class="rv-status">' + esc(st.text) + '</div>'
        + '<div class="rv-actions"><button type="button" class="rv-btn">' + esc(st.label) + '</button></div>'
        + '<div class="rv-quiz" hidden></div>';
      const btn = li.querySelector('.rv-btn'), area = li.querySelector('.rv-quiz');
      btn.addEventListener('click', async () => {
        if (st.action === 'peek') {
          area.hidden = !area.hidden;
          area.innerHTML = '<div class="nv-missed-a"><span>Answer:</span> ' + esc(strip(entry.a)) + '</div>';
          btn.textContent = area.hidden ? 'Show answer' : 'Hide answer';
          return;
        }
        if (st.action === 'retry') { btn.hidden = true; quiz(area, it.retry || it.question, ok => done(it, it.retry || it.question, ok, 'retry')); return; }
        // A new version: reuse one already made today, else ask for one
        let q = it.variant;
        if (!q) {
          btn.disabled = true; btn.textContent = 'Making a new question...';
          const res = await post('/api/review/variant', {
            folder: folder(), key: it.key, context: sectionText(box),
          }).catch(e => ({ error: String(e) }));
          if (!res || res.error || !res.item || !res.item.variant) {
            btn.disabled = false; btn.textContent = st.label;
            area.hidden = false;
            area.innerHTML = '<div class="rv-err">' + esc(res && res.reason === 'limit'
              ? res.error : 'Could not make a new question right now. Please try again in a moment.') + '</div>';
            return;
          }
          q = res.item.variant;
        }
        btn.hidden = true;
        quiz(area, q, ok => done(it, q, ok, 'variant'));
      });
      if (n >= SHOW) li.hidden = true;
      ul.appendChild(li);
    });
    if (list.length > SHOW) {
      const more = document.createElement('button');
      more.type = 'button';
      more.className = 'rv-btn rv-more';
      more.textContent = 'Show ' + (list.length - SHOW) + ' more';
      more.addEventListener('click', () => {
        ul.querySelectorAll('li[hidden]').forEach(li => { li.hidden = false; });
        more.remove();
      });
      box.appendChild(more);
    }
  }

  // The topic's own notes, so a new version stays on the same idea
  function sectionText(box) {
    const sec = box.closest('.nv-section');
    return sec ? sec.innerText.slice(0, 3000) : '';
  }

  async function done(it, q, correct, kind) {
    await record(q, correct, kind, it.key);
    refresh();
  }

  // One question, answered inline. onDone(correct) runs after "Continue".
  function quiz(area, q, onDone) {
    // Answer only once, however fast the buttons get clicked
    const doneOnce = onDone;
    let answered = false;
    onDone = ok => {
      if (answered) return;
      answered = true;
      area.querySelectorAll('button').forEach(b => { b.disabled = true; });
      doneOnce(ok);
    };
    area.hidden = false;
    const type = q.type === 'mc' && q.choices ? 'mc' : (q.type === 'tf' ? 'tf' : 'open');
    let html = '<div class="rv-q">' + esc(strip(q.question)) + '</div>';
    if (type === 'mc') {
      html += '<div class="rv-choices">' + q.choices.map((c, i) =>
        '<button type="button" class="rv-choice" data-i="' + i + '">' + String.fromCharCode(65 + i) + '. ' + esc(c) + '</button>').join('') + '</div>';
    } else if (type === 'tf') {
      html += '<div class="rv-choices rv-tf"><button type="button" class="rv-choice" data-v="1">True</button>'
        + '<button type="button" class="rv-choice" data-v="0">False</button></div>';
    } else {
      html += '<textarea class="rv-input" placeholder="Type your answer from memory, then check it"></textarea>'
        + '<button type="button" class="rv-btn rv-check">Check my answer</button>';
    }
    html += '<div class="rv-feedback" hidden></div>';
    area.innerHTML = html;
    const fb = area.querySelector('.rv-feedback');

    const finish = (correct, text) => {
      area.querySelectorAll('button').forEach(b => { b.disabled = true; });
      fb.hidden = false;
      fb.className = 'rv-feedback ' + (correct ? 'is-right' : 'is-wrong');
      fb.innerHTML = '<b>' + (correct ? 'Right!' : 'Not quite.') + '</b> ' + esc(text || '')
        + '<div><button type="button" class="rv-btn rv-continue">Continue</button></div>';
      fb.querySelector('.rv-continue').addEventListener('click', () => onDone(correct));
      if (typeof sndCorrect === 'function' && correct) try { sndCorrect(); } catch (e) {}
      if (typeof sndWrong === 'function' && !correct) try { sndWrong(); } catch (e) {}
    };

    if (type === 'mc') {
      area.querySelectorAll('.rv-choice').forEach(b => b.addEventListener('click', () => {
        const ok = +b.dataset.i === q.correct_index;
        area.querySelector('.rv-choice[data-i="' + q.correct_index + '"]').classList.add('is-right');
        if (!ok) b.classList.add('is-wrong');
        finish(ok, ok ? (q.explanation || '') : 'Answer: ' + q.choices[q.correct_index] + (q.explanation ? '. ' + q.explanation : ''));
      }));
    } else if (type === 'tf') {
      area.querySelectorAll('.rv-choice').forEach(b => b.addEventListener('click', () => {
        const ok = (b.dataset.v === '1') === !!q.correct_answer;
        b.classList.add(ok ? 'is-right' : 'is-wrong');
        finish(ok, (ok ? '' : 'Answer: ' + (q.correct_answer ? 'True' : 'False') + '. ') + (q.explanation || ''));
      }));
    } else {
      // Written: the same AI grader as the Practice Test gives a score and
      // real feedback. If grading fails (offline, limit), fall back to an
      // honest self-check against the model answer.
      const input = area.querySelector('.rv-input');
      const check = area.querySelector('.rv-check');
      const selfCheck = note => {
        fb.hidden = false;
        fb.className = 'rv-feedback';
        fb.innerHTML = (note ? '<div class="rv-note">' + esc(note) + '</div>' : '')
          + '<div class="nv-missed-a"><span>Answer:</span> ' + esc(strip(answerOf(q))) + '</div>'
          + '<div class="rv-self">Did you get it?'
          + '<button type="button" class="rv-btn rv-yes">Yes, I got it</button>'
          + '<button type="button" class="rv-btn rv-no">No, I missed it</button></div>';
        fb.querySelector('.rv-yes').addEventListener('click', () => onDone(true));
        fb.querySelector('.rv-no').addEventListener('click', () => onDone(false));
      };
      check.addEventListener('click', async () => {
        const answer = input.value.trim();
        if (!answer) { input.focus(); return; }
        check.disabled = true;
        check.textContent = 'Grading...';
        input.readOnly = true;
        let data = null;
        try {
          const grade = (typeof gradeAnswer === 'function')
            ? gradeAnswer({ question: q.question, model_answer: answerOf(q) }, answer)
            : fetch('/api/rate-answer', { method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ question: q.question, answer, model_answer: answerOf(q) }) }).then(r => r.json());
          data = await grade;
        } catch (e) { data = null; }
        check.hidden = true;
        if (!data || typeof data.score !== 'number') {
          const why = data && data.reason === 'limit' ? "You've used this month's graded answers, so check it yourself."
            : "Couldn't reach the grader, so check it yourself.";
          selfCheck(why);
          return;
        }
        const green = typeof QN_GREEN === 'number' ? QN_GREEN : 7;
        const amber = typeof QN_AMBER === 'number' ? QN_AMBER : 4;
        const ok = data.score >= green;
        const label = ok ? 'Right!' : data.score >= amber ? 'Almost.' : 'Not quite.';
        fb.hidden = false;
        fb.className = 'rv-feedback ' + (ok ? 'is-right' : data.score >= amber ? 'is-partial' : 'is-wrong');
        fb.innerHTML = '<div class="rv-grade"><b>' + label + '</b> <span class="rv-score">' + data.score + ' / 10</span></div>'
          + (data.feedback ? '<div class="rv-fb-text">' + esc(data.feedback) + '</div>' : '')
          + '<div class="nv-missed-a"><span>Model answer:</span> ' + esc(strip(answerOf(q))) + '</div>'
          + (ok ? '' : '<div class="rv-note">You need ' + green + ' or more for it to count. It comes back so you can try again.</div>')
          + '<div><button type="button" class="rv-btn rv-continue">Continue</button></div>';
        fb.querySelector('.rv-continue').addEventListener('click', () => onDone(ok));
        if (typeof sndCorrect === 'function' && ok) try { sndCorrect(); } catch (e) {}
        if (typeof sndWrong === 'function' && !ok) try { sndWrong(); } catch (e) {}
      });
    }
  }

  // ── Home screen: "Due today" card ────────────────────────────
  async function renderDueCard() {
    const slot = document.getElementById('reviewDueSlot');
    if (!slot) return;
    const old = document.getElementById('reviewDueCard');      // older layout
    if (old) old.remove();
    let data;
    try { data = await (await fetch('/api/review/due')).json(); } catch (e) { return; }
    if (!data || !data.total || !(data.lectures || []).length) { slot.innerHTML = ''; return; }
    const one = data.lectures.length === 1;
    slot.innerHTML =
        '<button type="button" class="rd-pill" title="A few minutes now keeps these in long-term memory">'
      + '\uD83D\uDCDA ' + (one ? '' : 'Review today ') + '<span class="rd-n">' + data.total + '</span>'
      + (one ? '<span class="rd-name">' + esc(data.lectures[0].name) + '</span>' : ' \u25BE') + '</button>';
    const open = async i => {
      if (typeof openHistory !== 'function') return;
      await openHistory(i);
      // Land on the first topic with something due
      setTimeout(() => {
        const tag = document.querySelector('#tab-notes .nv-weak');
        const sec = tag && tag.closest('.nv-section');
        const box = document.getElementById('tab-notes');
        if (sec && box) {
          sec.open = true;
          box.scrollTop = box.scrollTop + sec.getBoundingClientRect().top - box.getBoundingClientRect().top - 60;
        }
      }, 600);
    };
    const pill = slot.querySelector('.rd-pill');
    if (one) { pill.onclick = () => open(+data.lectures[0].index); return; }
    pill.onclick = e => {
      e.stopPropagation();
      let menu = slot.querySelector('.rd-menu');
      if (menu) { menu.remove(); return; }
      menu = document.createElement('div');
      menu.className = 'rd-menu';
      menu.innerHTML = '<div class="rd-sub">' + data.total + ' questions to review today</div>'
        + data.lectures.map(l => '<button type="button" class="rd-lec" data-i="' + l.index + '">' + esc(l.name)
          + '<span>' + l.due + '</span></button>').join('');
      slot.appendChild(menu);
      menu.querySelectorAll('.rd-lec').forEach(b => b.onclick = () => { menu.remove(); open(+b.dataset.i); });
      const away = ev => { if (!slot.contains(ev.target)) { menu.remove(); document.removeEventListener('click', away); } };
      setTimeout(() => document.addEventListener('click', away), 0);
    };
  }

  // Refresh the card whenever the lecture list is drawn
  document.addEventListener('DOMContentLoaded', () => {
    setTimeout(() => {
      if (typeof window.loadHistory === 'function') {
        const orig = window.loadHistory;
        window.loadHistory = async function () {
          const r = await orig.apply(this, arguments);
          renderDueCard();
          return r;
        };
      }
      renderDueCard();
    }, 300);
  });

  window.qnReviewRecord   = (q, correct, kind, key) => record(q, correct, kind, key);
  window.qnReviewRefresh  = refresh;
  window.qnReviewDueCard  = renderDueCard;
})();
