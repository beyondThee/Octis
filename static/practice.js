/**
 * practice.js
 * ─────────────────────────────────────────────────────────────
 * Practice Test & Weak Spot Tracker for Quick Notes
 */

// ── State ──────────────────────────────────────────────────────
var practiceQuestions    = [];
var practiceAnswers      = {};
var questionStartTime    = 0;
var currentQuestionIndex = 0;
var testCompleted        = false;
var flashcardsCompleted  = false;
var weakSpotUnlocked     = false;
var weakSpotQuestions    = [];
var weakSpotAnswers      = {};
var weakSpotIndex        = 0;
var isSubmitting         = false;   // blocks double submits
var studyCycle           = 0;       // increments each time both are finished
var weakSpotsBuiltCycle  = -1;      // which cycle the current weak spots came from

// ── Inject styles for the submit button + loading dots ─────────
(function injectStyles() {
  var css = document.createElement("style");
  css.textContent = [
    ".qn-submit{transition:transform .12s ease,background .2s ease,box-shadow .2s ease;}",
    ".qn-submit:hover:not(:disabled){transform:translateY(-2px);box-shadow:0 6px 16px rgba(0,0,0,.18);filter:brightness(1.08);}",
    ".qn-submit:active:not(:disabled){transform:translateY(1px) scale(.985);}",
    ".qn-dots{display:inline-flex;gap:6px;align-items:center;justify-content:center;}",
    ".qn-dots span{width:8px;height:8px;border-radius:50%;background:currentColor;display:inline-block;animation:qnBounce 1s infinite ease-in-out;}",
    ".qn-dots span:nth-child(2){animation-delay:.15s;}",
    ".qn-dots span:nth-child(3){animation-delay:.3s;}",
    "@keyframes qnBounce{0%,80%,100%{transform:translateY(0);opacity:.5;}40%{transform:translateY(-6px);opacity:1;}}",
    "#tab-test,#tab-weakspot{max-height:none;overflow:visible;}"
  ].join("");
  document.head.appendChild(css);
})();

// ── Helpers ────────────────────────────────────────────────────

// Claude sometimes leaves "A: answer" inside the question text.
// Strip it so open-ended questions never reveal their own answer.
function cleanQuestion(text) {
  if (!text) return "";
  var m = String(text).match(/^(.*?)[\s\/\-\u2013|]*\bA\s*:\s*.+$/);
  return (m ? m[1] : text).trim();
}

function calcAllowedSeconds(question, choices) {
  var qWords = String(question || "").trim().split(/\s+/).length;
  var cWords = choices ? choices.join(" ").trim().split(/\s+/).length : 0;
  return (qWords + cWords) * 2 + 10;
}

function isConfident(startTime, question, choices) {
  var elapsed = (Date.now() - startTime) / 1000;
  return elapsed <= calcAllowedSeconds(question, choices);
}

// Scroll the feedback into view so the user never hunts for it
function scrollIntoView(el) {
  if (!el) return;
  setTimeout(function () {
    try { el.scrollIntoView({ behavior: "smooth", block: "nearest" }); }
    catch (e) { el.scrollIntoView(); }
  }, 60);
}

// Sound lives in index.html; guard so this file works without it
// Pass mark for written answers. 6 = "core idea recalled, maybe thin".
// Deliberately below 7: this is retrieval practice, not an exam.
// Escape text before it goes into innerHTML. Lecture transcripts and
// model answers can contain < > & which would otherwise break markup.
// Offline and server problems get a calm inline panel. The old alert()
// put a raw urllib3 connection trace in front of the student.
// Practice-test and weak-spot state lives at module scope, so opening a
// different lecture has to clear it. Without this, switchTab() sees a
// non-empty practiceQuestions, skips the fetch entirely, and every lecture
// shows the last test that was generated.
// One-shot flash on an element. Re-triggerable: removing the class and
// forcing a reflow lets the same animation replay on the next answer.
function qnFlash(el, state) {
  if (!el) return;
  var cls = state === "wrong" ? "qn-flash-wrong" : "qn-flash-right";
  el.classList.remove("qn-flash-right", "qn-flash-wrong");
  void el.offsetWidth;                 // reflow, so the animation restarts
  el.classList.add(cls);
  setTimeout(function () { el.classList.remove(cls); }, 700);
}

// Icon + word first, colour second - so the verdict survives any palette.
function qnVerdict(state) {
  var M = { right:   ["qn-v-right",   "\u2713", "Correct"],
            partial: ["qn-v-partial", "~",       "Partly right"],
            wrong:   ["qn-v-wrong",   "\u2715", "Not quite"] };
  var v = M[state] || M.wrong;
  return "<span class='qn-verdict " + v[0] + "'><span class='qn-ico'>" +
         v[1] + "</span>" + v[2] + "</span>";
}

function qnSetProgress(id, done, total) {
  var bar = document.getElementById(id);
  if (!bar) return;
  var fill = bar.firstElementChild;
  if (total > 0) {
    bar.style.display = "";
    if (fill) fill.style.width = Math.min(100, (done / total) * 100) + "%";
  } else {
    bar.style.display = "none";
  }
}

function qnResetPractice() {
  practiceQuestions    = [];
  practiceAnswers      = {};
  currentQuestionIndex = 0;
  questionStartTime    = 0;
  testCompleted        = false;
  flashcardsCompleted  = false;
  weakSpotUnlocked     = false;
  weakSpotQuestions    = [];
  weakSpotAnswers      = {};
  weakSpotIndex        = 0;
  weakSpotsBuiltCycle  = -1;
  isSubmitting         = false;

  // wipe rendered questions so stale ones can never flash up
  ["testQuestions", "testResults"].forEach(function (id) {
    var el = document.getElementById(id);
    if (el) { el.style.display = "none"; el.innerHTML = ""; }
  });
  // hide only - these hold markup we need to keep
  qnSetProgress("testProg", 0, 0);
  ["testLoading", "testError"].forEach(function (id) {
    var el = document.getElementById(id);
    if (el) el.style.display = "none";
  });
  var ns = document.getElementById("testNotStarted");
  if (ns) ns.style.display = "block";
  var wc = document.getElementById("weakspotContent");
  if (wc) wc.innerHTML = "";
}

function qnTestError(reason, fallback) {
  var MSG = {
    offline: ["No internet connection",
      "Practice tests are written fresh from your lecture, so this step needs a connection. " +
      "Your recording and notes are safe \u2014 try again once you are back online."],
    timeout: ["That took longer than expected",
      "The server did not answer in time. Give it a minute and try again."],
    access: ["Your access has ended",
      "Renew from your account page to keep generating study material."],
    limit:  ["Monthly limit reached", fallback || "You've reached this month's limit."]
  };
  var m  = MSG[reason] || ["Could not build the test",
                           fallback || "Something went wrong. Please try again."];
  var el = document.getElementById("testError");
  if (!el) return;
  el.innerHTML = "<div class='qn-fb-head'>" + qnEsc(m[0]) + "</div>" +
                 "<div class='qn-fb-body'>" + qnEsc(m[1]) + "</div>";
  el.style.display = "block";
}

// A grade that never arrived must not be scored. Show why, leave Submit
// live, record nothing - silently marking the answer wrong is worse than
// any error message.
function qnAnswerError(fbId, reason, fallback) {
  var MSG = {
    offline: ["No internet connection",
      "Your answer needs the server to grade it. Nothing has been scored \u2014 " +
      "reconnect and press Submit again."],
    timeout: ["That took longer than expected",
      "The server did not answer in time. Press Submit again in a moment."],
    access: ["Your access has ended",
      "Renew from your account page to keep practising."],
    limit:  ["Monthly limit reached", fallback || "You've reached this month's grading limit."]
  };
  var m  = MSG[reason] || ["Could not grade that answer",
                           fallback || "Nothing has been scored. Please try Submit again."];
  var fb = document.getElementById(fbId);
  if (!fb) return;
  fb.className     = "qn-fb qn-fb-partial";
  fb.style.display = "block";
  fb.innerHTML = "<div class='qn-fb-head'>" + qnEsc(m[0]) + "</div>" +
                 "<div class='qn-fb-body'>" + qnEsc(m[1]) + "</div>";
}

function qnClearTestError() {
  var el = document.getElementById("testError");
  if (el) el.style.display = "none";
}

function qnEsc(s) {
  return String(s == null ? "" : s)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;")
    .replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

// A score on its own teaches nothing. Show what the answer should have
// been so the student can see the gap for themselves.
// Tint the student's own answer box and label it in words, so the
// red-is-mine / green-is-correct mapping never rests on colour alone.
function qnMarkAnswer(id, state) {
  var ta = document.getElementById(id);
  if (!ta) return;
  var LABEL = { right:   "Your answer \u2014 correct",
                partial: "Your answer \u2014 partly right",
                wrong:   "Your answer \u2014 not quite" };
  ta.readOnly  = true;
  ta.className = "qn-ans-" + state;
  if (!document.getElementById(id + "-tag")) {
    var tag = document.createElement("div");
    tag.id          = id + "-tag";
    tag.className   = "qn-ans-tag qn-ans-tag-" + state;
    tag.textContent = LABEL[state];
    ta.parentNode.insertBefore(tag, ta);
  }
}

function qnModelAnswer(text) {
  if (!text) return "";
  return "<div class='qn-fb-model'><div class='qn-fb-label'>Correct answer</div>" +
    "<div class='qn-fb-body'>" + qnEsc(text) + "</div></div>";
}

// Two separate questions, deliberately two separate numbers:
//   QN_PASS  - does this count as correct? (streak, weak-spot progress)
//   QN_GREEN - do we show it as fully right?
// A 6 is "core idea recalled but thin", so it earns the credit without
// earning the green. Keeping PASS low is what stopped the grading
// feeling punishing; keeping GREEN high keeps the colour honest.
var QN_PASS  = 6;
var QN_GREEN = 7;
var QN_AMBER = 4;

// One place decides right / partly / wrong, so the answer box, the
// feedback box and the written label can never drift apart. These
// mirror the scoring anchors the server grades against.
function qnState(score) {
  return score >= QN_GREEN ? "right" : score >= QN_AMBER ? "partial" : "wrong";
}

function sndCorrect()  { if (typeof soundCorrect  === "function") soundCorrect(); }
function sndWrong()    { if (typeof soundWrong    === "function") soundWrong(); }
function sndComplete(pct) { if (typeof soundComplete === "function") soundComplete(pct); }
function sndReset()    { if (typeof resetStreak   === "function") resetStreak(); }

function setLoading(btn) {
  if (!btn) return;
  btn.disabled = true;
  btn.dataset.label = btn.textContent;
  btn.innerHTML = "<span class='qn-dots'><span></span><span></span><span></span></span>";
}

// ── Early grading ──────────────────────────────────────────────
// Starts grading a written answer just before Submit is clicked, so the
// feedback shows up almost instantly. Two triggers:
//   1. The student was typing, then moves the mouse. Once per question,
//      so a fidgety mouse can't run up the bill.
//   2. The mouse goes onto the Submit button. Every time, so the button
//      always feels like it's working.
// A grade is only reused when the answer text is exactly the same, so
// editing after an early grade just grades the new text.
var earlyGrade = null;   // { key, promise } for the latest grade request
var earlyArm   = null;   // the written-answer box that is live right now

function gradeAnswer(q, answer) {
  var key = q.question + "\u0000" + answer;
  if (earlyGrade && earlyGrade.key === key) return earlyGrade.promise;

  var entry = { key: key };
  entry.promise = fetch("/api/rate-answer", {
    method:  "POST",
    headers: { "Content-Type": "application/json" },
    body:    JSON.stringify({ question: q.question, answer: answer, model_answer: q.model_answer })
  })
  .then(function (res) { return res.json(); })
  .then(function (data) {
    // never hand a failed grade back later; the next try asks again
    if ((data.error || typeof data.score !== "number") && earlyGrade === entry) earlyGrade = null;
    return data;
  }, function (err) {
    if (earlyGrade === entry) earlyGrade = null;
    throw err;
  });
  earlyGrade = entry;
  return entry.promise;
}

function startEarlyGrade() {
  if (!earlyArm || isSubmitting) return;
  var box = document.getElementById(earlyArm.boxId);
  var btn = document.getElementById(earlyArm.btnId);
  if (!box || !btn || btn.disabled) return;
  var answer = box.value.trim();
  if (answer) gradeAnswer(earlyArm.getQ(), answer);
}

function armEarlyGrade(boxId, btnId, getQ) {
  earlyArm = { boxId: boxId, btnId: btnId, getQ: getQ, typing: false, moveUsed: false, from: null };
  var box = document.getElementById(boxId);
  var btn = document.getElementById(btnId);
  if (!box || !btn) return;
  var arm = earlyArm;
  box.addEventListener("input", function () { arm.typing = true; arm.from = null; });
  btn.addEventListener("mouseenter", startEarlyGrade);
}

document.addEventListener("mousemove", function (e) {
  var arm = earlyArm;
  if (!arm || !arm.typing || arm.moveUsed) return;
  // ignore tiny jitters: the mouse has to really move (about 15px)
  if (!arm.from) { arm.from = { x: e.clientX, y: e.clientY }; return; }
  var dx = e.clientX - arm.from.x, dy = e.clientY - arm.from.y;
  if (dx * dx + dy * dy < 225) return;
  arm.moveUsed = true;
  arm.typing   = false;
  startEarlyGrade();
});

// ── Generate Practice Test ─────────────────────────────────────
function startPracticeTest() {
  // Reuse the already-generated test instead of paying for a new one
  if (practiceQuestions.length > 0) {
    practiceAnswers      = {};
    currentQuestionIndex = 0;
    testCompleted        = false;
    sndReset();
    document.getElementById("testNotStarted").style.display = "none";
    document.getElementById("testResults").style.display    = "none";
    showQuestion(0);
    return;
  }

  var notStarted = document.getElementById("testNotStarted");
  if (notStarted) notStarted.style.display = "none";
  qnClearTestError();
  document.getElementById("testLoading").style.display = "block";
  if (typeof showStudyTip === "function") showStudyTip();

  var transcript = document.getElementById("tab-transcript").textContent ||
                   window._currentNotesText || "";
  var avoid = qnNotesQuestions();

  fetch("/api/practice-test", {
    method:  "POST",
    headers: { "Content-Type": "application/json" },
    body:    JSON.stringify({
      transcript: transcript,
      avoid:      avoid,
      index:      (typeof window._currentResultsIndex === "number"
                   && window._currentResultsIndex >= 0)
                  ? window._currentResultsIndex : null
    })
  })
  .then(function (res) { return res.json(); })
  .then(function (data) {
    if (data.error) {
      document.getElementById("testLoading").style.display    = "none";
      document.getElementById("testNotStarted").style.display = "block";
      qnTestError(data.reason, data.error);
      return;
    }
    practiceQuestions    = (data.questions || []).map(function (q) {
      q.question = cleanQuestion(q.question);
      return q;
    });
    // Safety net: drop any test question that repeats one the notes
    // already ask (the server is told to skip them, this catches slips)
    practiceQuestions = practiceQuestions.filter(function (q) {
      return !avoid.some(function (a) { return qnSameQuestion(q.question, a); });
    });
    // "Which part is highlighted?" questions from the diagram cards (no AI)
    if (window.qnDiagrams) practiceQuestions = qnDiagrams.mixIntoTest(practiceQuestions);
    practiceAnswers      = {};
    currentQuestionIndex = 0;
    testCompleted        = false;
    document.getElementById("testLoading").style.display = "none";
    showQuestion(0);
  })
  .catch(function (err) {
    document.getElementById("testLoading").style.display    = "none";
    document.getElementById("testNotStarted").style.display = "block";
    qnTestError("", err.message);
  });
}

// A diagram question shows its picture under the question
function qnAddDiagram(wrap, q) {
  if (!q.diagram || !window.qnDiagrams) return;
  var fig = qnDiagrams.figure(q.diagram);
  var qEl = wrap.children[1];
  if (qEl) qEl.after(fig); else wrap.prepend(fig);
}

// ── Show Question ──────────────────────────────────────────────
function showQuestion(idx) {
  if (idx >= practiceQuestions.length) { showTestResults(); return; }
  qnSetProgress("testProg", idx, practiceQuestions.length);

  isSubmitting = false;
  var q    = practiceQuestions[idx];
  var wrap = document.getElementById("testQuestions");
  wrap.style.display = "block";
  questionStartTime  = Date.now();

  var typeLabel = q.type === "mc" ? "Multiple Choice" :
                  q.type === "tf" ? "True / False" : "Open Ended";

  var html = "<div style='margin-bottom:8px;font-size:12px;font-weight:600;color:var(--muted);letter-spacing:0.06em;'>" +
    "QUESTION " + (idx + 1) + " OF " + practiceQuestions.length +
    "<span style='float:right;background:var(--blue-light);color:var(--blue);padding:2px 10px;border-radius:20px;font-size:11px;'>" +
    typeLabel + "</span></div>" +
    "<div style='font-size:17px;font-weight:500;color:var(--text);margin-bottom:20px;line-height:1.5;'>" + q.question + "</div>";

  if (q.type === "mc") {
    html += "<div style='display:flex;flex-direction:column;gap:10px;'>";
    for (var i = 0; i < q.choices.length; i++) {
      html += "<button id='mc-" + i + "' class='qn-submit' onclick='answerMC(" + idx + "," + i + ")' " +
        "style='padding:13px 18px;background:var(--card);border:1px solid var(--border);border-radius:12px;" +
        "font-family:sans-serif;font-size:14px;color:var(--text);cursor:pointer;text-align:left;'>" +
        String.fromCharCode(65 + i) + ". " + q.choices[i] + "</button>";
    }
    html += "</div>";

  } else if (q.type === "tf") {
    html += "<div style='display:flex;gap:12px;'>" +
      "<button class='qn-submit' onclick='answerTF(" + idx + ",true)' style='flex:1;padding:14px;background:var(--card);border:1px solid var(--border);border-radius:12px;font-family:sans-serif;font-size:15px;font-weight:600;color:var(--text);cursor:pointer;'>True</button>" +
      "<button class='qn-submit' onclick='answerTF(" + idx + ",false)' style='flex:1;padding:14px;background:var(--card);border:1px solid var(--border);border-radius:12px;font-family:sans-serif;font-size:15px;font-weight:600;color:var(--text);cursor:pointer;'>False</button>" +
      "</div>";

  } else {
    html += "<textarea id='openEndedAnswer' placeholder='Type your answer here...' " +
      "style='width:100%;min-height:120px;background:var(--card);border:1px solid var(--border);border-radius:12px;" +
      "padding:14px;font-family:sans-serif;font-size:14px;color:var(--text);resize:vertical;outline:none;line-height:1.7;box-sizing:border-box;'></textarea>" +
      "<button id='qnSubmitBtn' class='qn-submit' onclick='submitOpenEnded(" + idx + ")' " +
      "style='width:100%;margin-top:10px;padding:13px;background:var(--blue);color:#fff;border:none;border-radius:12px;" +
      "font-family:sans-serif;font-size:14px;font-weight:600;cursor:pointer;'>Submit Answer</button>" +
      "<div id='openEndedFeedback' style='display:none;margin-top:14px;'></div>";
  }

  wrap.innerHTML = html;
  qnAddDiagram(wrap, q);
  earlyArm = null;
  if (q.type !== "mc" && q.type !== "tf") {
    armEarlyGrade("openEndedAnswer", "qnSubmitBtn", function () { return q; });
  }
}


// ── Questions the notes already ask ────────────────────────────
// The study-guide notes end each topic with "Q: ... / A: ...". The test
// should ask different things, so these go to the server as "avoid".
function qnNotesQuestions() {
  var notes = window._currentNotesText || "";
  var out = [], re = /^\s*Q[:.]\s*(.+)$/gm, m;
  while ((m = re.exec(notes))) out.push(m[1].replace(/\*\*/g, "").trim());
  return out.slice(0, 30);
}

function qnKeyWords(s) {
  var stop = { what: 1, which: 1, when: 1, where: 1, why: 1, how: 1, does: 1, the: 1, and: 1,
               that: 1, this: 1, with: 1, from: 1, into: 1, true: 1, false: 1, have: 1, been: 1 };
  return (String(s || "").toLowerCase().match(/[a-z0-9]{3,}/g) || [])
    .filter(function (w) { return !stop[w]; });
}

// Same question if 70%+ of the shorter one's key words appear in the other
function qnSameQuestion(a, b) {
  var wa = qnKeyWords(a), wb = qnKeyWords(b);
  if (wa.length < 2 || wb.length < 2) return false;
  var small = wa.length <= wb.length ? wa : wb;
  var big   = wa.length <= wb.length ? wb : wa;
  var hits = small.filter(function (w) { return big.indexOf(w) !== -1; }).length;
  return hits / small.length >= 0.7;
}

// ── Answer MC ──────────────────────────────────────────────────
function answerMC(idx, choiceIdx) {
  if (isSubmitting) return;
  isSubmitting = true;

  var q         = practiceQuestions[idx];
  var confident = isConfident(questionStartTime, q.question, q.choices);
  var correct   = choiceIdx === q.correct_index;

  practiceAnswers[idx] = { t: Date.now(), correct: correct, confident: confident, type: "mc" };
  if (window.qnReviewRecord && !q.diagram) qnReviewRecord(q, correct);   // spaced review list
  if (correct) sndCorrect(); else sndWrong();

  var btns = document.querySelectorAll("[id^='mc-']");
  for (var i = 0; i < btns.length; i++) {
    btns[i].disabled = true;
    if (i === q.correct_index) {
      btns[i].style.background  = "#EAF3DE";
      btns[i].style.borderColor = "#1D9E75";
      btns[i].style.color       = "#3B6D11";
    } else if (i === choiceIdx && !correct) {
      btns[i].style.background  = "#FCEBEB";
      btns[i].style.borderColor = "#D85A30";
      btns[i].style.color       = "#A32D2D";
    }
  }

  var wrap = document.getElementById("testQuestions");
  qnFlash(wrap, correct ? "right" : "wrong");
  var fb   = document.createElement("div");
  fb.style.cssText = "margin-top:14px;padding:12px 16px;border-radius:12px;background:" +
    (correct ? "#EAF3DE" : "#FCEBEB") + ";color:" + (correct ? "#3B6D11" : "#A32D2D") +
    ";font-size:14px;font-weight:500;";

  if (correct && confident)      fb.textContent = "Correct! Great confidence.";
  else if (correct)              fb.textContent = "Correct, but took a while — review this concept.";
  else                           fb.textContent = "Incorrect. Correct answer: " + String.fromCharCode(65 + q.correct_index) + ". " + q.choices[q.correct_index];

  wrap.appendChild(fb);
  appendNextBtn(wrap);
  scrollIntoView(fb);
}

// ── Answer TF ──────────────────────────────────────────────────
function answerTF(idx, answer) {
  if (isSubmitting) return;
  isSubmitting = true;

  var q         = practiceQuestions[idx];
  var confident = isConfident(questionStartTime, q.question, ["True", "False"]);
  var correct   = answer === q.correct_answer;

  practiceAnswers[idx] = { t: Date.now(), correct: correct, confident: confident, type: "tf" };
  if (window.qnReviewRecord && !q.diagram) qnReviewRecord(q, correct);   // spaced review list
  if (correct) sndCorrect(); else sndWrong();

  var wrap    = document.getElementById("testQuestions");
  var allBtns = wrap.querySelectorAll("button");
  for (var i = 0; i < allBtns.length; i++) allBtns[i].disabled = true;

  var fb = document.createElement("div");
  fb.style.cssText = "margin-top:14px;padding:12px 16px;border-radius:12px;background:" +
    (correct ? "#EAF3DE" : "#FCEBEB") + ";color:" + (correct ? "#3B6D11" : "#A32D2D") +
    ";font-size:14px;font-weight:500;";

  if (correct && confident)      fb.textContent = "Correct! Great confidence.";
  else if (correct)              fb.textContent = "Correct, but took a while — review this concept.";
  else                           fb.textContent = "Incorrect. Answer: " + (q.correct_answer ? "True" : "False") + ". " + (q.explanation || "");

  wrap.appendChild(fb);
  appendNextBtn(wrap);
  scrollIntoView(fb);
}

// ── Submit Open Ended ──────────────────────────────────────────
function submitOpenEnded(idx) {
  if (isSubmitting) return;

  var q      = practiceQuestions[idx];
  var answer = document.getElementById("openEndedAnswer").value.trim();
  if (!answer) return;

  isSubmitting  = true;
  var confident = isConfident(questionStartTime, q.question, null);
  var btn       = document.getElementById("qnSubmitBtn");
  setLoading(btn);

  gradeAnswer(q, answer)
  .then(function (data) {
    if (data.error || typeof data.score !== "number") {
      isSubmitting = false;
      if (btn) { btn.disabled = false; btn.textContent = btn.dataset.label || "Submit Answer"; }
      qnAnswerError("openEndedFeedback", data.reason, data.error);
      return;
    }
    var correct = data.score >= QN_PASS;
    practiceAnswers[idx] = { t: Date.now(), correct: correct, confident: confident, type: "open", score: data.score };
    if (window.qnReviewRecord && !q.diagram) qnReviewRecord(q, correct);   // spaced review list
    if (correct) sndCorrect(); else sndWrong();

    if (btn && btn.parentNode) btn.parentNode.removeChild(btn);

    var fb = document.getElementById("openEndedFeedback");
    var st = qnState(data.score);
    qnMarkAnswer("openEndedAnswer", st);
    qnFlash(document.getElementById("testQuestions"), st === "right" ? "right" : "wrong");
    fb.className = "qn-fb qn-fb-" + st;
    fb.style.display = "block";
    fb.innerHTML = "<div class='qn-fb-head'>" + qnVerdict(st) +
      "<span style='float:right;font-weight:400;opacity:.75;'>" + data.score + "/10</span></div>" +
      "<div class='qn-fb-body'>" + qnEsc(data.feedback) + "</div>" +
      qnModelAnswer(q.model_answer);

    appendNextBtn(document.getElementById("testQuestions"));
    scrollIntoView(fb);
  })
  .catch(function (err) {
    isSubmitting = false;
    if (btn) { btn.disabled = false; btn.textContent = btn.dataset.label || "Submit Answer"; }
    qnAnswerError("openEndedFeedback", "", err.message);
  });
}

// ── Next Button (guards against duplicates) ────────────────────
function appendNextBtn(wrap) {
  if (!wrap || wrap.querySelector(".qn-next")) return;   // never add twice
  var next = document.createElement("button");
  next.className   = "qn-next qn-submit";
  next.textContent = currentQuestionIndex + 1 < practiceQuestions.length ? "Next Question" : "See Results";
  next.style.cssText = "width:100%;margin-top:12px;padding:13px;background:var(--blue);color:#fff;" +
    "border:none;border-radius:12px;font-family:sans-serif;font-size:14px;font-weight:600;cursor:pointer;";
  next.onclick = function () { currentQuestionIndex++; showQuestion(currentQuestionIndex); };
  wrap.appendChild(next);
}

// ── Test Results ───────────────────────────────────────────────
function showTestResults() {
  qnSetProgress("testProg", 0, 0);
  testCompleted = true;
  document.getElementById("testQuestions").style.display = "none";

  var total = practiceQuestions.length, correct = 0, confident = 0;
  for (var k in practiceAnswers) {
    if (practiceAnswers[k].correct)   correct++;
    if (practiceAnswers[k].confident) confident++;
  }

  var pct   = total > 0 ? Math.round((correct / total) * 100) : 0;
  sndComplete(pct);          // chime at 70%+, low note below
  var color = pct >= 80 ? "#1D9E75" : pct >= 60 ? "#854F0B" : "#A32D2D";
  var msg   = pct >= 80 ? "Great job!" : pct >= 60 ? "Good effort — keep studying!" : "Keep practicing — you will get there!";

  var resultsEl = document.getElementById("testResults");
  resultsEl.style.display = "block";
  resultsEl.innerHTML =
    "<div style='text-align:center;padding:24px 0;'>" +
    "<div style='font-size:48px;font-weight:700;color:" + color + ";margin-bottom:4px;'>" + pct + "%</div>" +
    "<div style='font-size:16px;color:var(--text);font-weight:500;margin-bottom:4px;'>" + correct + "/" + total + " correct</div>" +
    "<div style='font-size:14px;color:var(--muted);margin-bottom:20px;'>" + msg + "</div>" +
    "<div style='font-size:13px;color:var(--muted);margin-bottom:24px;'>Confident on " + confident + "/" + total + " questions</div>" +
    "<button onclick='retakePracticeTest()' class='qn-submit' style='padding:12px 28px;background:transparent;border:1px solid var(--border);" +
    "border-radius:12px;font-family:sans-serif;font-size:14px;color:var(--text);cursor:pointer;'>Retake Test</button>" +
    "</div>";

  markCycleProgress();
}

// Retake reuses the SAME questions — no new API call, no new cost
function retakePracticeTest() {
  document.getElementById("testResults").style.display   = "none";
  document.getElementById("testQuestions").style.display = "block";
  practiceAnswers      = {};
  currentQuestionIndex = 0;
  testCompleted        = false;
  showQuestion(0);
}

// ── Weak Spot Tracker ──────────────────────────────────────────
function markCycleProgress() {
  if (testCompleted && flashcardsCompleted) {
    studyCycle++;
    weakSpotUnlocked = true;

    var btn = document.getElementById("weakspotTabBtn");
    if (btn) {
      btn.style.opacity = "1";
      btn.style.cursor  = "pointer";
      btn.innerHTML     = "Weak Spots";
      btn.title         = "";
    }

    // First time: build immediately.
    // Later cycles: keep the old set, offer a refresh button instead.
    if (weakSpotsBuiltCycle === -1) buildWeakSpotTest();
    else                            showRefreshPrompt();
  }
}

// Kept for backwards compatibility with older calls
function checkWeakSpotUnlock() { markCycleProgress(); }

function showRefreshPrompt() {
  if (weakSpotsBuiltCycle >= studyCycle) return;
  var wrap = document.getElementById("weakspotContent");
  if (!wrap || document.getElementById("qnRefreshWeak")) return;

  var bar = document.createElement("div");
  bar.id = "qnRefreshWeak";
  bar.style.cssText = "margin-bottom:16px;padding:14px;border-radius:12px;background:#FAEEDA;text-align:center;";
  bar.innerHTML =
    "<div style='font-size:14px;color:#854F0B;margin-bottom:10px;'>You finished the flashcards and test again.</div>" +
    "<button onclick='buildWeakSpotTest()' class='qn-submit' style='padding:10px 22px;background:#D85A30;color:#fff;border:none;" +
    "border-radius:10px;font-family:sans-serif;font-size:14px;font-weight:600;cursor:pointer;'>Update my weak spots</button>";
  wrap.insertBefore(bar, wrap.firstChild);
}

function buildWeakSpotTest() {
  weakSpotQuestions = [];

  for (var i = 0; i < practiceQuestions.length; i++) {
    var a = practiceAnswers[i];
    if (a && (!a.correct || !a.confident)) weakSpotQuestions.push(practiceQuestions[i]);
  }

  if (window._weakFlashcards) weakSpotQuestions = weakSpotQuestions.concat(window._weakFlashcards);

  weakSpotIndex       = 0;
  weakSpotAnswers     = {};
  weakSpotsBuiltCycle = studyCycle;
  sndReset();

  var content = document.getElementById("weakspotContent");
  if (!content) return;

  if (weakSpotQuestions.length === 0) {
    content.innerHTML =
      "<div style='text-align:center;padding:40px 0;'>" +
      "<div style='font-size:32px;margin-bottom:12px;'>🏆</div>" +
      "<div style='font-family:serif;font-size:20px;color:var(--text);'>No weak spots found!</div>" +
      "<div style='font-size:14px;color:var(--muted);margin-top:8px;'>You aced everything with confidence.</div>" +
      "</div>";
    return;
  }

  showWeakSpotQuestion();
}

function showWeakSpotQuestion() {
  isSubmitting = false;

  var idx = -1;
  for (var i = weakSpotIndex; i < weakSpotQuestions.length; i++) {
    var a = weakSpotAnswers[i];
    if (!a || !a.correct || !a.confident) { idx = i; break; }
  }

  if (idx === -1) { showWeakSpotResults(); return; }
  weakSpotIndex = idx;

  var q    = weakSpotQuestions[idx];
  var wrap = document.getElementById("weakspotContent");
  if (!wrap) return;
  questionStartTime = Date.now();

  var typeLabel = q.type === "mc" ? "Multiple Choice" :
                  q.type === "tf" ? "True / False" : "Open Ended";

  var html =
    "<div style='margin-bottom:8px;font-size:12px;font-weight:600;color:#D85A30;letter-spacing:0.06em;'>" +
    "WEAK SPOT " + (idx + 1) + " OF " + weakSpotQuestions.length +
    "<span style='float:right;background:#FCEBEB;color:#A32D2D;padding:2px 10px;border-radius:20px;font-size:11px;'>" +
    typeLabel + "</span></div>" +
    "<div style='font-size:17px;font-weight:500;color:var(--text);margin-bottom:20px;line-height:1.5;'>" +
    cleanQuestion(q.question) + "</div>";

  if (q.type === "mc" && q.choices) {
    html += "<div style='display:flex;flex-direction:column;gap:10px;'>";
    for (var j = 0; j < q.choices.length; j++) {
      html += "<button id='wmc-" + j + "' class='qn-submit' onclick='answerWeakMC(" + j + ")' " +
        "style='padding:13px 18px;background:var(--card);border:1px solid var(--border);border-radius:12px;" +
        "font-family:sans-serif;font-size:14px;color:var(--text);cursor:pointer;text-align:left;'>" +
        String.fromCharCode(65 + j) + ". " + q.choices[j] + "</button>";
    }
    html += "</div>";

  } else if (q.type === "tf") {
    html += "<div style='display:flex;gap:12px;'>" +
      "<button class='qn-submit' onclick='answerWeakTF(true)' style='flex:1;padding:14px;background:var(--card);border:1px solid var(--border);" +
      "border-radius:12px;font-family:sans-serif;font-size:15px;font-weight:600;color:var(--text);cursor:pointer;'>True</button>" +
      "<button class='qn-submit' onclick='answerWeakTF(false)' style='flex:1;padding:14px;background:var(--card);border:1px solid var(--border);" +
      "border-radius:12px;font-family:sans-serif;font-size:15px;font-weight:600;color:var(--text);cursor:pointer;'>False</button>" +
      "</div>";

  } else {
    html += "<textarea id='weakOpenAnswer' placeholder='Type your answer...' " +
      "style='width:100%;min-height:100px;background:var(--card);border:1px solid var(--border);border-radius:12px;" +
      "padding:14px;font-family:sans-serif;font-size:14px;color:var(--text);resize:vertical;outline:none;box-sizing:border-box;'></textarea>" +
      "<button id='qnWeakSubmitBtn' class='qn-submit' onclick='submitWeakOpen()' style='width:100%;margin-top:10px;padding:13px;background:#D85A30;color:#fff;" +
      "border:none;border-radius:12px;font-family:sans-serif;font-size:14px;font-weight:600;cursor:pointer;'>Submit</button>" +
      "<div id='weakOpenFeedback' style='display:none;margin-top:14px;'></div>";
  }

  wrap.innerHTML = html;
  qnAddDiagram(wrap, q);
  earlyArm = null;
  if (q.type !== "mc" && q.type !== "tf") {
    armEarlyGrade("weakOpenAnswer", "qnWeakSubmitBtn", function () { return q; });
  }
}

function answerWeakMC(choiceIdx) {
  if (isSubmitting) return;
  isSubmitting = true;

  var q         = weakSpotQuestions[weakSpotIndex];
  var confident = isConfident(questionStartTime, q.question, q.choices);
  var correct   = choiceIdx === q.correct_index;
  weakSpotAnswers[weakSpotIndex] = { t: Date.now(), correct: correct, confident: confident, type: "mc" };
  if (window.qnReviewRecord && !q.diagram) qnReviewRecord(q, correct);   // spaced review list
  if (correct && confident) sndCorrect(); else sndWrong();

  var btns = document.querySelectorAll("[id^='wmc-']");
  for (var i = 0; i < btns.length; i++) {
    btns[i].disabled = true;
    // set colour too, not just background - these stay pale in dark mode,
    // so inheriting var(--text) made the label invisible
    if (i === q.correct_index) {   // eslint-disable-line
      btns[i].style.background = "#EAF3DE"; btns[i].style.borderColor = "#1D9E75";
      btns[i].style.color = "#3B6D11";
    } else if (i === choiceIdx && !correct) {
      btns[i].style.background = "#FCEBEB"; btns[i].style.borderColor = "#D85A30";
      btns[i].style.color = "#A32D2D";
    }
  }

  var wrap = document.getElementById("weakspotContent");
  var fb   = document.createElement("div");
  fb.style.cssText = "margin-top:14px;padding:12px 16px;border-radius:12px;font-size:14px;font-weight:500;background:" +
    (correct && confident ? "#EAF3DE" : "#FCEBEB") + ";color:" + (correct && confident ? "#3B6D11" : "#A32D2D") + ";";

  if (correct && confident) fb.textContent = "Mastered!";
  else if (correct)         fb.textContent = "Correct, but not confident yet. You will see this again.";
  else                      fb.textContent = "Incorrect. Correct: " + String.fromCharCode(65 + q.correct_index) + ". " + q.choices[q.correct_index];

  wrap.appendChild(fb);
  appendWeakNextBtn(wrap);
  scrollIntoView(fb);
}

function answerWeakTF(answer) {
  if (isSubmitting) return;
  isSubmitting = true;

  var q         = weakSpotQuestions[weakSpotIndex];
  var confident = isConfident(questionStartTime, q.question, ["True", "False"]);
  var correct   = answer === q.correct_answer;
  weakSpotAnswers[weakSpotIndex] = { t: Date.now(), correct: correct, confident: confident, type: "tf" };
  if (window.qnReviewRecord && !q.diagram) qnReviewRecord(q, correct);   // spaced review list
  if (correct && confident) sndCorrect(); else sndWrong();

  var wrap    = document.getElementById("weakspotContent");
  var allBtns = wrap.querySelectorAll("button");
  for (var i = 0; i < allBtns.length; i++) allBtns[i].disabled = true;

  var fb = document.createElement("div");
  fb.style.cssText = "margin-top:14px;padding:12px 16px;border-radius:12px;font-size:14px;font-weight:500;background:" +
    (correct && confident ? "#EAF3DE" : "#FCEBEB") + ";color:" + (correct && confident ? "#3B6D11" : "#A32D2D") + ";";

  if (correct && confident) fb.textContent = "Mastered!";
  else if (correct)         fb.textContent = "Correct, but not confident yet.";
  else                      fb.textContent = "Incorrect. Answer: " + (q.correct_answer ? "True" : "False");

  wrap.appendChild(fb);
  appendWeakNextBtn(wrap);
  scrollIntoView(fb);
}

function submitWeakOpen() {
  if (isSubmitting) return;

  var q      = weakSpotQuestions[weakSpotIndex];
  var answer = document.getElementById("weakOpenAnswer").value.trim();
  if (!answer) return;

  isSubmitting  = true;
  var confident = isConfident(questionStartTime, q.question, null);
  var btn       = document.getElementById("qnWeakSubmitBtn");
  setLoading(btn);

  gradeAnswer(q, answer)
  .then(function (data) {
    if (data.error || typeof data.score !== "number") {
      isSubmitting = false;
      if (btn) { btn.disabled = false; btn.textContent = btn.dataset.label || "Submit"; }
      qnAnswerError("weakOpenFeedback", data.reason, data.error);
      return;
    }
    var correct = data.score >= QN_PASS;
    weakSpotAnswers[weakSpotIndex] = { t: Date.now(), correct: correct, confident: confident, type: "open", score: data.score };
    if (window.qnReviewRecord && !q.diagram) qnReviewRecord(q, correct);   // spaced review list
    if (correct && confident) sndCorrect(); else sndWrong();

    if (btn && btn.parentNode) btn.parentNode.removeChild(btn);

    var fb = document.getElementById("weakOpenFeedback");
    // correct but hesitant reads as partial - they knew it, but not solidly
    var st = qnState(data.score);
    qnMarkAnswer("weakOpenAnswer", st);
    // mastery needs speed as well as accuracy, so a correct but hesitant
    // answer keeps an amber box even though the answer itself reads green
    fb.className = "qn-fb " + (correct && confident ? "qn-fb-right" : correct ? "qn-fb-partial" : "qn-fb-" + st);
    fb.style.display = "block";
    qnFlash(document.getElementById("weakspotContent"), st === "right" ? "right" : "wrong");
    fb.innerHTML = "<div class='qn-fb-head'>" + qnVerdict(st) +
      (correct && confident ? " <span style='font-weight:700;'>\u2014 Mastered!</span>" : "") +
      "<span style='float:right;font-weight:400;opacity:.75;'>" + data.score + "/10</span></div>" +
      "<div class='qn-fb-body'>" + qnEsc(data.feedback) + "</div>" +
      qnModelAnswer(q.model_answer);

    appendWeakNextBtn(document.getElementById("weakspotContent"));
    scrollIntoView(fb);
  })
  .catch(function (err) {
    isSubmitting = false;
    if (btn) { btn.disabled = false; btn.textContent = btn.dataset.label || "Submit"; }
    qnAnswerError("weakOpenFeedback", "", err.message);
  });
}

function appendWeakNextBtn(wrap) {
  if (!wrap || wrap.querySelector(".qn-next")) return;   // never add twice
  var next = document.createElement("button");
  next.className   = "qn-next qn-submit";
  next.textContent = "Next";
  next.style.cssText = "width:100%;margin-top:12px;padding:13px;background:#D85A30;color:#fff;" +
    "border:none;border-radius:12px;font-family:sans-serif;font-size:14px;font-weight:600;cursor:pointer;";
  next.onclick = function () { weakSpotIndex++; showWeakSpotQuestion(); };
  wrap.appendChild(next);
}

function showWeakSpotResults() {
  sndComplete();
  var content = document.getElementById("weakspotContent");
  if (!content) return;
  content.innerHTML =
    "<div style='text-align:center;padding:40px 0;'>" +
    "<div style='font-size:48px;margin-bottom:12px;'>🎯</div>" +
    "<div style='font-family:serif;font-size:22px;color:var(--text);margin-bottom:8px;'>All Weak Spots Cleared!</div>" +
    "<div style='font-size:14px;color:var(--muted);margin-bottom:24px;'>You have mastered every concept you were struggling with.</div>" +
    "<button onclick='replayWeakSpots()' class='qn-submit' style='padding:12px 28px;background:var(--blue);color:#fff;" +
    "border:none;border-radius:12px;font-family:sans-serif;font-size:14px;font-weight:600;cursor:pointer;'>Practice These Again</button>" +
    "</div>";
}

// Replay the SAME weak spots — the set only changes via "Update my weak spots"
function replayWeakSpots() {
  weakSpotIndex   = 0;
  weakSpotAnswers = {};
  showWeakSpotQuestion();
}

// ── Hook into flashcard completion ────────────────────────────
document.addEventListener("DOMContentLoaded", function () {
  setTimeout(function () {
    if (typeof window.showStudyDone === "function") {
      var _orig = window.showStudyDone;
      window.showStudyDone = function () {
        flashcardsCompleted    = true;
        window._weakFlashcards = [];
        if (typeof studyCards !== "undefined" && typeof studyQueue !== "undefined") {
          for (var i = 0; i < studyCards.length; i++) {
            // Only cards the student actually missed this round. (studyQueue
            // holds every card, so checking it made ALL cards "weak".)
            var missedIt = (typeof studyMissed !== "undefined")
              ? studyMissed.has(i) : studyQueue.indexOf(i) !== -1;
            if (missedIt) {
              window._weakFlashcards.push({
                type: "open",
                question: cleanQuestion(studyCards[i].q),
                model_answer: studyCards[i].a
              });
            }
          }
        }
        markCycleProgress();
        _orig();
      };
    }
  }, 500);
});
