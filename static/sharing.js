// sharing.js
// =========
// Note sharing screens: the Share card on your own lectures, the
// "Shared with me" list on the home screen, and the shared-lecture card
// (Add to my lectures, Remove, Block, Report).
// The app's Flask side is shared_notes.py.

(function () {
  "use strict";

  function esc(t) {
    var d = document.createElement("div");
    d.textContent = t == null ? "" : String(t);
    return d.innerHTML;
  }

  async function api(method, url, body) {
    try {
      var res = await fetch(url, {
        method: method,
        headers: { "Content-Type": "application/json" },
        body: body ? JSON.stringify(body) : undefined,
      });
      var data = {};
      try { data = await res.json(); } catch (e) {}
      if (!res.ok && !data.error) data.error = "Something went wrong. Please try again.";
      return data;
    } catch (e) {
      return { error: "No internet connection right now. Sharing needs the internet.", reason: "offline" };
    }
  }

  // ── Overlay (one at a time) ──────────────────────────────────
  function overlay() {
    return document.getElementById("shareOverlay");
  }
  function openSheet(html) {
    document.getElementById("shareSheet").innerHTML = html;
    overlay().classList.add("visible");
    openedAt = Date.now();
  }
  var openedAt = 0;
  window.qnCloseShare = function (ev) {
    if (ev && ev.target && ev.target.id !== "shareOverlay") return;
    // A double-click on Share lands its 2nd click on the dark background.
    // Don't let that close the window the 1st click just opened.
    if (ev && Date.now() - openedAt < 600) return;
    overlay().classList.remove("visible");
  };
  document.addEventListener("keydown", function (e) {
    if (e.key === "Escape" && overlay() && overlay().classList.contains("visible")) {
      overlay().classList.remove("visible");
    }
  });

  function head(title) {
    return '<div class="settings-head"><div class="settings-title">' + esc(title) +
      '</div><button class="settings-x" onclick="qnCloseShare()" aria-label="Close">&times;</button></div>';
  }

  // ════════════════════════════════════════════════════════════
  // OWNER: Share card
  // ════════════════════════════════════════════════════════════
  var shareIndex = -1;

  window.qnOpenShare = function () {
    shareIndex = window._currentResultsIndex;
    if (typeof shareIndex !== "number" || shareIndex < 0) {
      alert("Open a saved lecture to share it.");
      return;
    }
    var title = document.getElementById("titleText").textContent || "this lecture";
    openSheet(
      head("Share lecture") +
      '<div class="share-sub"><b>' + esc(title) + '</b></div>' +
      '<div class="share-note">Classmates get their own copy of your ' +
      '<b>notes, flashcards, summary and practice test</b>. ' +
      'Never your recording or transcript.</div>' +
      '<div class="share-linkbox" id="shareLinkBox">' + linkBoxEmpty() + '</div>' +
      '<div class="share-or"><span>or send by email</span></div>' +
      '<label class="settings-label" for="shareEmails">CLASSMATE\'S EMAIL</label>' +
      '<div class="share-row">' +
        '<input id="shareEmails" class="share-input" type="text" placeholder="classmate@school.edu" ' +
          'onkeydown="if(event.key===\'Enter\') qnShareSend()" autocomplete="off">' +
        '<button class="share-primary" id="shareSendBtn" onclick="qnShareSend()">Send</button>' +
      '</div>' +
      '<div class="share-hint">Send to several at once with commas. No account yet? They get a free-trial link.</div>' +
      '<div class="share-msg" id="shareMsg"></div>'
    );
    // Show the QR code straight away: no extra button to press.
    qnMakeLink();
  };

  // ── Copy link / QR code ──────────────────────────────────────
  function linkBoxEmpty() {
    return '<div class="share-qr share-qr-empty"><div class="share-spinner"></div></div>' +
      '<div class="share-linkside">' +
        '<div class="share-linktitle">Scan with a phone camera</div>' +
        '<div class="share-linktext" id="shareLinkWait">Getting your QR code ready...</div>' +
        '<div class="share-msg" id="shareLinkMsg"></div>' +
      '</div>';
  }

  function niceDate(stamp) {
    var d = new Date(stamp);
    if (isNaN(d)) return "";
    return d.toLocaleDateString(undefined, { month: "long", day: "numeric" });
  }

  function qrSvg(text) {
    var qr = qrcode(0, "M");     // 0 = pick the size that fits
    qr.addData(text);
    qr.make();
    return qr.createSvgTag({ cellSize: 4, margin: 2, scalable: true,
                             alt: "QR code for the shared notes" });
  }

  var currentLink = "";

  function showLink(link) {
    currentLink = link.url;
    var views = link.views || 0;
    document.getElementById("shareLinkBox").innerHTML =
      '<div class="share-qr">' + qrSvg(link.url) + '</div>' +
      '<div class="share-linkside">' +
        '<div class="share-linktitle">Scan with a phone camera</div>' +
        '<button class="share-primary" id="shareCopyBtn" onclick="qnCopyLink()">Copy link</button>' +
        '<div class="share-linktext">Anyone with the QR code or link can see these notes. ' +
          'Their copy is deleted on <b>' + esc(niceDate(link.expires_at)) + '</b>.' +
          (views ? ' Opened ' + views + (views === 1 ? ' time.' : ' times.') : '') +
        '</div>' +
        '<div class="share-msg" id="shareLinkMsg"></div>' +
      '</div>';
  }

  window.qnMakeLink = async function () {
    var forIndex = shareIndex;
    var data = await api("POST", "/api/share/lecture/" + forIndex + "/link");
    if (forIndex !== shareIndex || !document.getElementById("shareLinkBox")) return;
    if (data.error || !data.link) {
      var wait = document.getElementById("shareLinkWait");
      if (wait) wait.textContent = "";
      var msg = document.getElementById("shareLinkMsg");
      msg.className = "share-msg";
      msg.innerHTML = esc(data.error || "Something went wrong.") +
        ' <button class="share-link-btn" onclick="qnRetryLink()">Try again</button>';
      return;
    }
    showLink(data.link);
    if (typeof loadHistory === "function") loadHistory();
  };

  window.qnRetryLink = function () {
    document.getElementById("shareLinkBox").innerHTML = linkBoxEmpty();
    qnMakeLink();
  };

  window.qnCopyLink = async function () {
    var btn = document.getElementById("shareCopyBtn");
    try {
      await navigator.clipboard.writeText(currentLink);
    } catch (e) {
      // Older webviews: copy through a hidden text box
      var t = document.createElement("textarea");
      t.value = currentLink;
      document.body.appendChild(t);
      t.select();
      document.execCommand("copy");
      t.remove();
    }
    btn.textContent = "Copied!";
    btn.classList.add("done");
    setTimeout(function () { btn.textContent = "Copy link"; btn.classList.remove("done"); }, 2000);
  };


  window.qnShareSend = async function () {
    var input = document.getElementById("shareEmails");
    var emails = (input.value || "").trim();
    var msg = document.getElementById("shareMsg");
    var btn = document.getElementById("shareSendBtn");
    if (!emails) { msg.className = "share-msg"; msg.textContent = "Type a classmate's email first."; return; }
    btn.disabled = true;
    btn.textContent = "Sending...";
    msg.className = "share-msg ok";
    msg.textContent = "Getting your practice test ready to send. This can take a few seconds.";
    var data = await api("POST", "/api/share/lecture/" + shareIndex, { emails: emails });
    btn.disabled = false;
    btn.textContent = "Send";
    if (data.error) {
      msg.className = "share-msg";
      msg.textContent = data.error;
      return;
    }
    var sent = (data.added || []).concat(data.skipped || []);
    msg.className = "share-msg ok";
    msg.textContent = "Sent to " + sent.join(", ") + ". It shows up in their app under Shared with me.";
    input.value = "";
    if (typeof loadHistory === "function") loadHistory();
  };

  // Called at the end of showResults(): set up the Share button / banner
  window.qnShareAfterShow = function (results) {
    var entry = (results && (results.entry || results)) || {};
    var btn = document.getElementById("shareBtn");
    var banner = document.getElementById("sharedBanner");
    var transcriptBtn = document.querySelector(".tab-btn[onclick*=\"'transcript'\"]");
    var fromSomeone = !!results.shared_by;
    var unsaved = (window._currentResultsIndex == null || window._currentResultsIndex < 0);
    var ungenerated = entry.status === "ungenerated";

    if (btn) btn.style.display = (fromSomeone || unsaved || ungenerated) ? "none" : "";
    if (btn) btn.classList.toggle("on", !!results.share_id);
    if (banner) {
      banner.style.display = fromSomeone ? "" : "none";
      if (fromSomeone) {
        banner.innerHTML = 'Shared by <b>' + esc(results.shared_by) + '</b>. This is your own copy. ' +
          '<button class="share-link-btn" data-id="' + esc(results.shared_from) + '" ' +
          'onclick="qnOpenReport(this.dataset.id)">Report</button>';
      }
    }
    // Shared copies have no transcript. Hide the tab so practice tests
    // are built from the notes instead.
    if (transcriptBtn) transcriptBtn.style.display = fromSomeone ? "none" : "";
    if (fromSomeone) document.getElementById("tab-transcript").textContent = "";
  };

  // ════════════════════════════════════════════════════════════
  // SHARED WITH ME (home screen)
  // ════════════════════════════════════════════════════════════
  var view = "mine";
  var sharedCache = [];

  window.qnShowList = function (which) {
    view = which;
    document.getElementById("listTabMine").classList.toggle("active", which === "mine");
    document.getElementById("listTabShared").classList.toggle("active", which === "shared");
    document.getElementById("historyList").style.display = which === "mine" ? "" : "none";
    document.getElementById("sharedList").style.display = which === "shared" ? "" : "none";
    if (which === "shared") qnLoadShared();
  };

  window.qnLoadShared = async function (quiet) {
    var box = document.getElementById("sharedList");
    if (!quiet && view === "shared") box.innerHTML = '<div class="history-empty">Loading...</div>';
    var data = await api("GET", "/api/shared");
    if (data.error) {
      if (!quiet) box.innerHTML = '<div class="history-empty">' + esc(data.error) + '</div>';
      return;
    }
    sharedCache = data.notes || [];
    var fresh = sharedCache.filter(function (n) { return n.new; }).length;
    var badge = document.getElementById("sharedBadge");
    badge.textContent = fresh;
    badge.style.display = fresh ? "" : "none";

    if (!sharedCache.length) {
      box.innerHTML = '<div class="history-empty">Nothing shared with you yet.<br>' +
        'When a classmate shares a lecture with your email, it shows up here.</div>';
      return;
    }
    box.innerHTML = sharedCache.map(function (n, i) {
      var meta = [n.class_name, n.lecture_date].filter(Boolean).map(esc).join(" &nbsp;·&nbsp; ");
      return '<div class="history-card" onclick="qnOpenShared(' + i + ')">' +
        '<div class="history-info">' +
          '<div class="history-name">' + esc(n.title) +
            (n.new ? ' <span class="share-new">NEW</span>' : '') +
            (n.saved_index != null ? ' <span class="share-saved">ADDED</span>' : '') + '</div>' +
          '<div class="history-meta">From ' + esc(n.owner) + (meta ? ' &nbsp;·&nbsp; ' + meta : '') + '</div>' +
        '</div><span class="history-arrow">›</span></div>';
    }).join("");
  };

  var openNote = null;

  window.qnOpenShared = async function (i) {
    var n = sharedCache[i];
    if (!n) return;
    openSheet(head(n.title) + '<div class="share-empty">Loading...</div>');
    var data = await api("GET", "/api/shared/" + encodeURIComponent(n.id));
    if (data.error) {
      openSheet(head(n.title) + '<div class="share-msg">' + esc(data.error) + '</div>');
      qnLoadShared(true);
      return;
    }
    openNote = data;
    var cards = (data.flashcards || "").split("\n").filter(function (l) { return /^\s*Q:/.test(l); }).length;
    var testQs = 0;
    try { testQs = (JSON.parse(data.practice_test || "{}").questions || []).length; } catch (e) {}
    var saved = data.saved_index != null;
    openSheet(
      head(data.title) +
      '<div class="share-sub">From <b>' + esc(data.owner) + '</b>' +
        (data.class_name ? ' · ' + esc(data.class_name) : '') +
        (data.lecture_date ? ' · ' + esc(data.lecture_date) : '') + '</div>' +
      '<div class="share-note">' + (cards || testQs ? "Includes " + [
          cards ? "<b>" + cards + " flashcards</b>" : "",
          testQs ? "a <b>" + testQs + "-question practice test</b>" : ""].filter(Boolean).join(" and ") + ". " : "") +
        'Add it to your lectures to study the flashcards, take a practice test, or use it in Cram.</div>' +
      '<button class="share-primary wide" onclick="qnSaveShared()">' +
        (saved ? "Open my copy" : "Add to my lectures") + '</button>' +
      '<div class="settings-label" style="margin-top:18px;">NOTES</div>' +
      '<div class="share-preview">' + esc(data.notes || "No notes.") + '</div>' +
      '<div class="share-footer">' +
        '<button class="share-link-btn" onclick="qnRemoveShared()">Remove from my list</button>' +
        '<button class="share-link-btn" onclick="qnBlockShared()">Block ' + esc(data.owner) + '</button>' +
        '<button class="share-link-btn danger" data-id="' + esc(data.id) + '" onclick="qnOpenReport(this.dataset.id)">Report</button>' +
      '</div>'
    );
    // Show the notes formatted, the same way the Notes tab does
    var prev = document.querySelector("#shareSheet .share-preview");
    if (prev && data.notes && typeof window.renderNotes === "function") {
      try { window.renderNotes(data.notes, prev, { plain: true }); } catch (e) {}
    }
    qnLoadShared(true);   // clears the NEW badge
  };

  window.qnSaveShared = async function () {
    if (!openNote) return;
    var data = await api("POST", "/api/shared/" + encodeURIComponent(openNote.id) + "/save");
    if (data.error) { alert(data.error); return; }
    overlay().classList.remove("visible");
    qnLoadShared(true);
    if (typeof loadHistory === "function") await loadHistory();
    if (typeof openHistory === "function") openHistory(data.index);
  };

  window.qnRemoveShared = async function () {
    if (!openNote) return;
    if (!confirm("Remove \"" + openNote.title + "\" from your Shared with me list?\n\nA copy you already added to your lectures stays.")) return;
    var data = await api("POST", "/api/shared/" + encodeURIComponent(openNote.id) + "/remove");
    if (data.error) { alert(data.error); return; }
    overlay().classList.remove("visible");
    qnLoadShared();
  };

  window.qnBlockShared = async function () {
    if (!openNote) return;
    if (!confirm("Block " + openNote.owner + "?\n\nYou won't get lectures or emails from them any more, and everything they shared disappears from your list. They aren't told.")) return;
    var data = await api("POST", "/api/shared/" + encodeURIComponent(openNote.id) + "/block");
    if (data.error) { alert(data.error); return; }
    overlay().classList.remove("visible");
    qnLoadShared();
  };

  // ── Report ────────────────────────────────────────────────────
  var REASONS = [
    ["harassment", "Harassment or bullying"],
    ["cheating", "Cheating (exam answers, selling notes)"],
    ["copyright", "Copyright (not theirs to share)"],
    ["spam", "Spam"],
    ["other", "Something else"],
  ];

  window.qnOpenReport = function (noteId) {
    openSheet(
      head("Report") +
      '<div class="share-note">Reports go to the Quick Notes team. The person isn\'t told who reported them.</div>' +
      REASONS.map(function (r, i) {
        return '<label class="share-reason"><input type="radio" name="shareReason" value="' + r[0] + '"' +
          (i === 0 ? " checked" : "") + '> ' + esc(r[1]) + '</label>';
      }).join("") +
      '<textarea id="reportDetails" class="share-input" rows="3" maxlength="1000" ' +
        'placeholder="Anything else we should know? (optional)" style="margin-top:10px;width:100%;"></textarea>' +
      '<div class="share-msg" id="reportMsg"></div>' +
      '<button class="share-primary wide" id="reportBtn" data-id="' + esc(noteId) + '" ' +
        'onclick="qnSendReport(this.dataset.id)">Send report</button>'
    );
  };

  window.qnSendReport = async function (noteId) {
    var picked = document.querySelector('input[name="shareReason"]:checked');
    var btn = document.getElementById("reportBtn");
    btn.disabled = true;
    var data = await api("POST", "/api/shared/" + encodeURIComponent(noteId) + "/report", {
      reason: picked ? picked.value : "other",
      details: document.getElementById("reportDetails").value,
    });
    if (data.error) {
      btn.disabled = false;
      document.getElementById("reportMsg").textContent = data.error;
      return;
    }
    openSheet(head("Thanks") +
      '<div class="share-note">Your report was sent. We\'ll look at it soon.</div>' +
      '<div class="share-note">Want to stop seeing this person\'s lectures? Open the lecture under ' +
      '<b>Shared with me</b> and press <b>Block</b>.</div>' +
      '<button class="share-primary wide" onclick="qnCloseShare()">Done</button>');
  };

  // ── "New lecture shared with you" pop-up ─────────────────────
  // Shows once per shared lecture, so a classmate doesn't need the email.
  function seenPopups() {
    try { return JSON.parse(localStorage.getItem("qn-share-popups") || "[]"); } catch (e) { return []; }
  }
  function markPopup(id) {
    var seen = seenPopups();
    seen.push(id);
    try { localStorage.setItem("qn-share-popups", JSON.stringify(seen.slice(-500))); } catch (e) {}
  }
  function maybePopup() {
    if (overlay().classList.contains("visible")) return;
    var seen = seenPopups();
    var i = sharedCache.findIndex(function (n) { return n.new && seen.indexOf(n.id) === -1; });
    if (i < 0) return;
    var n = sharedCache[i];
    markPopup(n.id);
    var others = sharedCache.filter(function (x) { return x.new && x.id !== n.id; }).length;
    openSheet(
      head("New shared lecture") +
      '<div class="share-note"><b>' + esc(n.owner) + '</b> shared <b>' + esc(n.title) + '</b> with you.' +
        (others ? " You have " + others + " more under <b>Shared with me</b>." : "") + '</div>' +
      '<button class="share-primary wide" onclick="qnOpenShared(' + i + ')">Open it</button>' +
      '<button class="share-link-btn" style="display:block;margin:10px auto 0;" onclick="qnCloseShare()">Later</button>'
    );
  }

  // Check for new shares on start, and every 10 minutes
  async function poll() {
    if (!document.getElementById("sharedList")) return;
    await qnLoadShared(true);
    // Not in the middle of a recording, test or study session
    var home = document.getElementById("home-screen");
    var recording = typeof isRecording !== "undefined" && isRecording;
    if (home && home.style.display !== "none" && !recording) maybePopup();
  }
  setTimeout(poll, 4000);
  setInterval(poll, 10 * 60 * 1000);
})();
