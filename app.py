"""
app.py
=======
Flask server — the new entry point for Study Companion.
Replaces ui.py and main.py.

Install:
  pip install flask

Run:
  python app.py

The app opens automatically in your default browser.
"""

import threading
import time
import json
import random
import os
from datetime import datetime
from flask import Flask, render_template, jsonify, request, Response
from recorder import Recorder
from live_paragraphs import ParagraphSplitter
from transcriber import Transcriber
import requests
from note_generator import NoteGenerator, login, verify_token, WEBSITE_URL
from output_saver import OutputSaver
import file_import
import tempfile
import uuid
import functools
import store
import shared_notes
import notes_edit
import slides
import diagrams

app = Flask(__name__, static_folder='static', static_url_path='/static')
# Re-read templates when they change on disk. Without this, Jinja caches the
# compiled index.html at startup and edits only appear after a full restart.
app.config['TEMPLATES_AUTO_RELOAD'] = True
# Uploaded lecture recordings can be big (a 2 hour video), but not endless.
app.config['MAX_CONTENT_LENGTH'] = 2 * 1024 * 1024 * 1024

# ── Only the Quick Notes window may use this local server ──────
# The app's backend listens on this laptop (127.0.0.1:5000). Without a
# check, any website open in the student's browser could send it commands
# (save notes, start a recording) or, through a DNS trick, read lectures.
#   1. The address must be this laptop by name (blocks DNS tricks).
#   2. Requests from other websites are refused (the browser marks them).
#   3. The desktop app makes a new random key every launch and adds it to
#      every request its own window sends. Nobody else knows it.
# Running `python app.py` by hand (testing) has no key, so only 1 and 2 apply.
import hmac  # noqa: E402

LOCAL_KEY = os.environ.get("QN_LOCAL_KEY", "")
LOCAL_HOSTS = ("127.0.0.1", "localhost")


@app.before_request
def only_this_app():
    host = (request.host or "").rsplit(":", 1)[0].lower()
    if host not in LOCAL_HOSTS:
        return "Forbidden", 403
    site = request.headers.get("Sec-Fetch-Site", "")
    if site and site not in ("same-origin", "none"):
        return "Forbidden", 403
    origin = request.headers.get("Origin")
    if origin is not None and origin != f"http://{request.host}":
        return "Forbidden", 403
    if LOCAL_KEY and not hmac.compare_digest(
            request.headers.get("X-QN-Key", "").encode(), LOCAL_KEY.encode()):
        return "Forbidden", 403


# ── Data directory setup ───────────────────────────────────────
OCTIS_DATA_DIR = os.path.join(os.path.expanduser("~"), "Documents", "Octis")
os.makedirs(OCTIS_DATA_DIR, exist_ok=True)
HISTORY_FILE = os.path.join(OCTIS_DATA_DIR, "lecture_history.json")
LICENSE_FILE = os.path.join(OCTIS_DATA_DIR, "license.json")


def load_license():
    if os.path.exists(LICENSE_FILE):
        try:
            with open(LICENSE_FILE) as f:
                return json.load(f)
        except Exception:
            return {}
    return {}


def save_license(data):
    with open(LICENSE_FILE, "w") as f:
        json.dump(data, f)


def load_history():
    if os.path.exists(HISTORY_FILE):
        try:
            with open(HISTORY_FILE) as f:
                return json.load(f)
        except Exception:
            return []
    return []


def save_history(h):
    with open(HISTORY_FILE, "w") as f:
        json.dump(h, f, indent=2)


def current_email():
    """
    The signed-in account. state["email"] is empty for a moment at
    startup while the session check runs in a background thread, so
    fall back to the saved session file rather than returning nothing.
    """
    email = (state.get("email") or "").strip().lower()
    if not email:
        email = (load_license().get("email") or "").strip().lower()
    return email


def load_user_history():
    """
    Return only the lectures belonging to the currently logged-in account,
    as (full_index, entry) pairs so callers can write back correctly.
    """
    history = load_history()
    email   = (state.get("email") or "").strip().lower()

    # The session check runs in a background thread on startup, so
    # state["email"] may not be populated yet when the page first loads.
    if not email:
        email = (load_license().get("email") or "").strip().lower()

    # No one signed in — show nothing rather than leaking recordings.
    if not email:
        return []

    # One-time migration: lectures made before accounts were scoped have
    # no "email". Claim them for the FIRST account that signs in after
    # updating, then never again — otherwise a brand new account could
    # take over someone else's recordings.
    marker = os.path.join(OCTIS_DATA_DIR, ".history_claimed")
    if not os.path.exists(marker):
        changed = False
        for entry in history:
            if not entry.get("email"):
                entry["email"] = email
                changed = True
        if changed:
            save_history(history)
        try:
            with open(marker, "w") as f:
                f.write(email)
        except Exception:
            pass

    return [
        (i, e) for i, e in enumerate(history)
        if (e.get("email") or "").strip().lower() == email
    ]


# ── App state ──────────────────────────────────────────────────
state = {
    "recording":    False,
    "paused":       False,
    "generating":   False,
    "transcript":   "",
    "status":       "",
    "results":      None,
    "recorder":     None,
    "transcriber":  None,
    "record_start": None,
    "licensed":     False,
    "trial_ended":  False,
    "jwt_token":    "",
    "email":        "",
    "plan":         "",
    # False until the startup session check finishes. Without this the
    # UI asks "are you licensed?" before the check completes, gets False,
    # and wrongly shows the login screen every launch.
    "session_checked": False,
}

# Load and validate saved session on startup
def _validate_session():
    try:
        saved = load_license()
        token = saved.get("token", "")
        email = saved.get("email", "")
        if token and email:
            valid, info = verify_token(token, email)
            if valid:
                trial_ended = info.get("trial_ended", False)
                state["licensed"]    = not trial_ended
                state["trial_ended"] = trial_ended
                state["jwt_token"]   = token
                state["email"]       = email
                state["plan"]        = info.get("plan", "")
            else:
                # Token invalid or expired — require login again
                state["licensed"]    = False
                state["trial_ended"] = info.get("trial_ended", False) if isinstance(info, dict) else False
        else:
            # No saved session — user must log in
            state["licensed"] = False
    finally:
        # Always mark the check complete, even if it errored, so the
        # UI never waits forever.
        state["session_checked"] = True

threading.Thread(target=_validate_session, daemon=True).start()


# Load Whisper at startup in background
def _load_whisper():
    state["status"] = "Loading Whisper model..."
    state["transcriber"] = Transcriber(model_size="base")
    state["status"] = "Ready"

threading.Thread(target=_load_whisper, daemon=True).start()


# ── Routes ─────────────────────────────────────────────────────

@app.route("/api/license/status")
def license_status():
    return jsonify({
        "licensed":    state["licensed"],
        "trial_ended": state["trial_ended"],
        "email":       state["email"],
        "plan":        state["plan"],
        "checking":    not state["session_checked"],
    })


@app.route("/api/auth/login", methods=["POST"])
def auth_login():
    data     = request.get_json()
    email    = data.get("email", "").strip()
    password = data.get("password", "").strip()

    if not email or not password:
        return jsonify({"valid": False, "error": "Please enter your email and password"}), 400

    valid, result, info = login(email, password)

    if valid:
        trial_ended = info.get("trial_ended", False) if info else False
        state["licensed"]    = not trial_ended
        state["trial_ended"] = trial_ended
        state["jwt_token"]   = result
        state["email"]       = email
        state["plan"]        = info.get("plan", "") if info else ""
        save_license({"token": result, "email": email})
        return jsonify({"valid": True, "trial_ended": trial_ended})

    # Login refused. If it's an expired account, show the upgrade wall
    # instead of a misleading "wrong password" message.
    if info and info.get("trial_ended"):
        state["licensed"]    = False
        state["trial_ended"] = True
        return jsonify({"valid": False, "trial_ended": True, "error": result}), 403

    return jsonify({"valid": False, "error": result}), 401


@app.route("/")
def index():
    return render_template("index.html")


@app.route("/api/history")
def get_history():
    return jsonify([e for _, e in load_user_history()])


# ── Busy check (used by the desktop app's update popup) ────────
# The "Update ready" popup must never interrupt a recording or a
# generation. Electron asks /api/busy before showing it and waits
# until the app is idle. Besides recording/generating, these count
# requests that are waiting on Claude right now (practice tests,
# cram, generating a saved lecture...).
_busy_lock     = threading.Lock()
_busy_requests = 0


def counts_as_busy(fn):
    @functools.wraps(fn)
    def wrapper(*args, **kwargs):
        global _busy_requests
        with _busy_lock:
            _busy_requests += 1
        try:
            return fn(*args, **kwargs)
        finally:
            with _busy_lock:
                _busy_requests -= 1
    return wrapper


@app.route("/api/busy")
def get_busy():
    with _busy_lock:
        waiting = _busy_requests
    busy = bool(state["recording"] or state["generating"] or waiting > 0)
    return jsonify({"busy": busy})


@app.route("/api/status")
def get_status():
    return jsonify({
        "recording":  state["recording"],
        "paused":     state["paused"],
        "generating": state["generating"],
        "status":     state["status"],
        "transcript": state["transcript"],
        "results":    state["results"],
    })


@app.route("/api/start", methods=["POST"])
def start_recording():
    if state["transcriber"] is None:
        return jsonify({"error": "Whisper is still loading, please wait..."}), 503

    # If a recording is somehow still running (page reloaded, double
    # click, second window), stop it first. Two recordings at once mixed
    # their words and lecture clocks together in the live transcript.
    old = state.get("recorder")
    if old is not None:
        old.stop_flag.set()
    state["record_id"] = state.get("record_id", 0) + 1

    state["recording"]    = True
    state["paused"]       = False
    state["results"]      = None
    # Exact clock time the lecture began — used to group recordings into
    # classes later. Only the date was kept before, which can't tell a
    # Tuesday 2pm class from a Thursday 9am lab.
    state["started_at"]   = datetime.now().isoformat(timespec="seconds")
    state["record_start"] = datetime.now()
    state["status"]       = "Recording..."
    state["transcript"]   = ""
    state["pass1_segs"]   = []   # base model segments in order
    state["pass2_segs"]   = {}   # small model corrections keyed by group
    state["typing_queue"] = []   # words waiting to be typed onto screen
    # Lecture clock for the [12:30] paragraph times: wall time minus pauses
    state["record_start_ts"] = time.time()
    state["paused_total"]    = 0.0
    state["paused_at"]       = None
    splitter = ParagraphSplitter()
    state["splitter"] = splitter

    recorder = Recorder()
    state["recorder"] = recorder

    def loop():
        for item in recorder.record_in_chunks(chunk_seconds=30):
            if not state["recording"] or state["recorder"] is not recorder:
                break
            if state["paused"]:
                continue

            pass_num = item[0]
            text     = item[1]

            if pass_num == 1:
                words = item[2]
                state["pass1_segs"].append(text)
                chunk_start, chunk_len, timed = item[3], item[4], item[5]
                if chunk_start is None:
                    offset = _lecture_seconds(time.time())
                else:
                    offset = _lecture_seconds(chunk_start)
                # Queue words for smooth typing effect, with a paragraph
                # marker wherever the speaker paused for 2+ seconds
                state["typing_queue"].extend(
                    splitter.add_chunk(offset, chunk_len, timed, words)
                )

            elif pass_num == 2:
                group = item[2]
                state["pass2_segs"][group] = text
                # Rebuild best transcript
                state["transcript"] = _build_transcript()

    threading.Thread(target=loop, daemon=True).start()
    return jsonify({"ok": True})


def _lecture_seconds(wall_ts):
    """Seconds into the lecture at wall-clock time wall_ts, not counting pauses."""
    start = state.get("record_start_ts") or wall_ts
    return max(0.0, wall_ts - start - state.get("paused_total", 0.0))


def _build_transcript():
    """Returns best available transcript — pass2 where available, pass1 otherwise."""
    pass1 = state.get("pass1_segs", [])
    pass2 = state.get("pass2_segs", {})

    if not pass1:
        return ""

    parts = []
    for i in range(0, len(pass1), 2):
        group = i // 2
        if group in pass2:
            parts.append(pass2[group])
        else:
            parts.extend(pass1[i:i+2])

    return " ".join(parts)


@app.route("/api/words")
def stream_words():
    """
    Server-Sent Events endpoint that streams words one by one
    from the typing queue so the frontend can animate them smoothly.
    """
    my_id = state.get("record_id")

    def generate():
        import time
        while state.get("recording") or state.get("typing_queue"):
            # A newer recording started: this old stream must stop, or it
            # steals words meant for the new one.
            if state.get("record_id") != my_id:
                break
            if state.get("typing_queue"):
                item = state["typing_queue"].pop(0)
                if isinstance(item, dict):
                    # New paragraph marker, e.g. {"p": "12:30"}
                    yield f"data: {json.dumps(item)}\n\n"
                    continue
                yield f"data: {json.dumps({'w': item})}\n\n"
                time.sleep(0.08)   # 80ms between words — smooth typing speed
            else:
                time.sleep(0.05)

    return Response(generate(), mimetype="text/event-stream",
                    headers={"Cache-Control": "no-cache",
                             "X-Accel-Buffering": "no"})


@app.route("/api/pause", methods=["POST"])
def pause_recording():
    state["paused"] = not state["paused"]
    # Keep the paragraph clock in lecture time: paused minutes don't count
    if state["paused"]:
        state["paused_at"] = time.time()
    else:
        if state.get("paused_at"):
            state["paused_total"] = state.get("paused_total", 0.0) + time.time() - state["paused_at"]
        state["paused_at"] = None
        # Speech after a resume always starts a fresh paragraph
        if state.get("splitter"):
            state["splitter"].break_next()
    state["status"] = "Paused" if state["paused"] else "Recording..."
    return jsonify({"paused": state["paused"]})


@app.route("/api/history/<int:index>")
def get_history_entry(index):
    scoped = load_user_history()
    if index < 0 or index >= len(scoped):
        return jsonify({"error": "Entry not found"}), 404

    entry  = scoped[index][1]
    folder = entry.get("folder", "")

    def read_file(name):
        path = os.path.join(folder, name)
        if os.path.exists(path):
            with open(path, "r", encoding="utf-8") as f:
                content = f.read()
            # Strip the header line we added in output_saver
            lines = content.split("\n")
            if len(lines) > 2:
                return "\n".join(lines[2:]).strip()
        return "File not found."

    # A slide lecture made before slide pictures went into the notes: add them once
    if entry.get("slides") and entry.get("status", "generated") == "generated" and folder:
        _slides_into_notes(folder, only_once=True)

    return jsonify({
        "name":       entry.get("name", "Lecture"),
        "date":       entry.get("date", ""),
        "duration":   entry.get("duration", ""),
        "status":     entry.get("status", "generated"),
        "folder":     folder,
        "notes":      read_file("notes.txt"),
        "flashcards": read_file("flashcards.txt"),
        "summary":    read_file("summary.txt"),
        "transcript": read_file("transcript.txt"),
        # Sharing: who shared it with me, or the id of my shared copy
        "shared_by":   entry.get("shared_by", ""),
        "shared_from": entry.get("shared_from", ""),
        "share_id":    entry.get("share_id", ""),
        "slides":      bool(entry.get("slides")),
    })


@app.route("/api/generate-saved/<int:index>", methods=["POST"])
@counts_as_busy
def generate_saved(index):
    """
    Generate notes for a lecture that was saved but never generated
    (recorded while offline or while the site was down).
    """
    scoped = load_user_history()
    if index < 0 or index >= len(scoped):
        return jsonify({"error": "Entry not found"}), 404

    full_index, entry = scoped[index]
    history = load_history()
    folder  = entry.get("folder", "")

    # Read the saved raw transcript
    tpath = os.path.join(folder, "transcript.txt")
    if not os.path.exists(tpath):
        return jsonify({"error": "No transcript found for this lecture"}), 404
    with open(tpath, "r", encoding="utf-8") as f:
        content = f.read()
    lines      = content.split("\n")
    transcript = "\n".join(lines[2:]).strip() if len(lines) > 2 else content.strip()

    if not transcript:
        return jsonify({"error": "This lecture has no transcript to generate from"}), 400

    try:
        gen = NoteGenerator(jwt_token=state["jwt_token"])
        if entry.get("source") == "document":
            # Uploaded slides/docs count as textbook pages, not lecture hours
            results = gen.generate_document(transcript, entry.get("doc_kind", "document"))
        else:
            results = gen.generate(transcript)
    except Exception as e:
        reason = getattr(e, "reason", "")
        # A raw connection failure means there's no internet — treat as offline
        msg = str(e).lower()
        if not reason and ("connection" in msg or "resolve" in msg or "getaddrinfo" in msg
                           or "max retries" in msg or "timed out" in msg):
            reason = "offline"
        return jsonify({"error": str(e), "reason": reason}), 502

    # Overwrite the saved files with the freshly generated content
    OutputSaver().save({**results, "transcript": transcript}, transcript, folder=folder)
    _slides_into_notes(folder, results)
    prefetch_practice_test(folder, transcript)

    # Update the history entry: new title, mark as generated
    name = results.get("title", "").strip() or entry.get("name", "Lecture")
    entry["name"]   = name
    entry["status"] = "generated"
    history[full_index] = entry
    save_history(history)

    results["transcript"] = transcript
    return jsonify({**results, "name": name, "status": "generated"})



@app.route("/api/textbook", methods=["POST"])
@counts_as_busy
def add_textbook():
    data          = request.get_json()
    index         = data.get("index", -1)
    textbook_text = data.get("text", "").strip()

    if not textbook_text:
        return jsonify({"error": "No textbook text provided"}), 400

    scoped = load_user_history()
    if index == -1:
        if not scoped:
            return jsonify({"error": "Entry not found"}), 404
        entry = scoped[-1][1]
    elif 0 <= index < len(scoped):
        entry = scoped[index][1]
    else:
        return jsonify({"error": "Entry not found"}), 404

    folder = entry.get("folder", "")

    def read_file(name):
        path = os.path.join(folder, name)
        if os.path.exists(path):
            with open(path, "r", encoding="utf-8") as f:
                content = f.read()
            lines = content.split("\n")
            return "\n".join(lines[2:]).strip() if len(lines) > 2 else content.strip()
        return ""

    transcript = read_file("transcript.txt")
    summary    = read_file("summary.txt")   # keep this unchanged
    if not transcript and entry.get("shared_from"):
        # Shared copies come without a transcript, so build on the notes
        transcript = notes_edit.strip_images(read_file("notes.txt")).strip()

    if not transcript:
        return jsonify({"error": "Transcript not found"}), 404

    def generate():
        try:
            state["generating"] = True
            state["status"]     = "Combining lecture and textbook content..."

            # Notes the student edited: build on THEIR version (so lines
            # they deleted stay deleted), then put back any line they wrote
            # and every picture, in case the AI dropped them.
            old_notes = read_file("notes.txt")
            old_cards = read_file("flashcards.txt")
            edited    = notes_edit.is_edited(folder)
            base      = read_file("notes_ai.txt")
            source    = notes_edit.strip_images(old_notes).strip() if edited else transcript
            if not source:
                source = transcript

            generator = NoteGenerator(jwt_token=state["jwt_token"])
            results   = generator.generate_with_textbook(source, textbook_text)

            ai_notes       = results.get("notes", "")
            new_notes      = ai_notes
            new_flashcards = results.get("flashcards", "")
            if new_notes and old_notes:
                new_notes = notes_edit.keep_student_lines(ai_notes, old_notes,
                                                          base if edited else old_notes)

            # Keep the old notes and cards so the student can undo this
            def keep(name, text):
                notes_edit._write(os.path.join(folder, name), notes_edit.HEADER_NOTES + text)
            if new_notes and old_notes:
                keep("notes_before_textbook.txt", old_notes)
                keep("flashcards_before_textbook.txt", old_cards)
                ai_path = os.path.join(folder, "notes_ai.txt")
                if os.path.exists(ai_path):
                    os.replace(ai_path, os.path.join(folder, "notes_ai_before_textbook.txt"))
                else:
                    try:
                        os.remove(os.path.join(folder, "notes_ai_before_textbook.txt"))
                    except OSError:
                        pass

            # Save updated notes and flashcards to the SAME folder
            if new_notes:
                notes_edit.write_notes(folder, new_notes)
                # The AI's own words, so the next edit/rewrite can tell
                # the student's lines apart
                notes_edit._write(os.path.join(folder, "notes_ai.txt"),
                                  notes_edit.HEADER_NOTES + ai_notes)

            if new_flashcards:
                notes_edit._write(os.path.join(folder, "flashcards.txt"),
                                  notes_edit.HEADER_CARDS + new_flashcards)

            # Return updated results — summary stays the same
            state["results"] = {
                "notes":      new_notes or old_notes,
                "flashcards": new_flashcards or old_cards,
                "summary":    summary,
                "can_undo":   bool(new_notes and old_notes),
                "transcript": transcript,
                "entry":      entry,
                "_index":     index if index != -1 else len(scoped) - 1,
            }
            state["generating"] = False
            state["status"]     = "Done!"

        except Exception as e:
            state["status"]     = f"Error: {e}"
            state["generating"] = False

    state["results"] = None
    threading.Thread(target=generate, daemon=True).start()
    return jsonify({"ok": True})


@app.route("/api/rename", methods=["POST"])
def rename_entry():
    data    = request.get_json()
    index   = data.get("index", -1)
    name    = data.get("name", "").strip()
    history = load_history()
    scoped  = load_user_history()

    if index == -1:
        # Most recent entry belonging to this account (just recorded)
        if scoped:
            history[scoped[-1][0]]["name"] = name
    elif 0 <= index < len(scoped):
        history[scoped[index][0]]["name"] = name

    save_history(history)
    return jsonify({"ok": True})


@app.route("/api/auth/logout", methods=["POST"])
def auth_logout():
    """Sign the user out and clear the saved session from disk."""
    state["licensed"]    = False
    state["trial_ended"] = False
    state["jwt_token"]   = ""
    state["email"]       = ""
    state["plan"]        = ""
    state["session_checked"] = True
    try:
        if os.path.exists(LICENSE_FILE):
            os.remove(LICENSE_FILE)
    except Exception:
        pass
    return jsonify({"ok": True})


# Note sharing routes (/api/share/..., /api/shared/...). See shared_notes.py.
shared_notes.register(
    app, state, load_user_history, load_history, save_history, store.load_classes)


@app.route("/api/lecture/<int:index>/flashcards", methods=["POST"])
def save_flashcards(index):
    """
    Persist edited flashcards back to the lecture's folder. Without this
    every edit was lost as soon as the lecture was closed.
    """
    scoped = load_user_history()
    if index < 0 or index >= len(scoped):
        return jsonify({"error": "Entry not found"}), 404

    entry  = scoped[index][1]
    folder = entry.get("folder", "")
    text   = (request.get_json() or {}).get("flashcards", "")

    path = os.path.join(folder, "flashcards.txt")
    if not os.path.exists(path):
        return jsonify({"error": "Lecture files not found"}), 404

    try:
        # Keep the header line output_saver wrote, replace the body.
        with open(path, "r", encoding="utf-8") as f:
            existing = f.read().split("\n")
        header = "\n".join(existing[:2]) if len(existing) > 2 else ""
        with open(path, "w", encoding="utf-8") as f:
            f.write((header + "\n" + text) if header else text)
    except Exception as e:
        return jsonify({"error": str(e)}), 500

    return jsonify({"ok": True})


@app.route("/api/lecture/<int:index>/progress", methods=["GET", "POST"])
def card_progress(index):
    """Read or update per-card mastery for a lecture."""
    scoped = load_user_history()
    if index < 0 or index >= len(scoped):
        return jsonify({"error": "Entry not found"}), 404

    folder = scoped[index][1].get("folder", "")

    if request.method == "GET":
        return jsonify(store.load_progress(folder))

    data = request.get_json() or {}
    card = store.record_answer(
        folder,
        data.get("card", ""),
        bool(data.get("correct")),
        bool(data.get("confident")),
    )
    return jsonify(card)



# ── Spaced review of missed questions (store.review_*) ─────────

def _my_folder(folder):
    """Only lectures that belong to the signed-in account."""
    if not isinstance(folder, str):
        return ""
    folder = folder.strip()
    if not folder:
        return ""
    mine = {e.get("folder", "") for _, e in load_user_history()}
    return folder if folder in mine else ""


def _json_body():
    """The request's JSON object, or {} for anything else (junk, a list, nothing)."""
    data = request.get_json(silent=True)
    return data if isinstance(data, dict) else {}


# Editing notes + pictures in notes (/api/notes/...). See notes_edit.py.
notes_edit.register(app, _my_folder)
# Slides tab + label-the-diagram cards. See slides.py and diagrams.py.
diagrams.register(app, _my_folder)


@app.route("/api/review", methods=["GET"])
def review_list():
    folder = _my_folder(request.args.get("folder"))
    if not folder:
        return jsonify({"items": []})
    return jsonify({"items": list(store.load_review(folder).values()),
                    "today": datetime.now().date().isoformat()})


@app.route("/api/review/answer", methods=["POST"])
def review_answer():
    data   = _json_body()
    folder = _my_folder(data.get("folder"))
    if not folder:
        return jsonify({"ok": False})
    q   = data.get("question")
    q   = q if isinstance(q, dict) else {}
    key = str(data.get("key") or q.get("question") or "").strip()
    if data.get("correct"):
        item = store.review_right(folder, key, data.get("kind") or "other")
    else:
        item = store.review_miss(folder, q, key=key)
    return jsonify({"ok": True, "item": item})


@app.route("/api/review/variant", methods=["POST"])
@counts_as_busy
def review_variant():
    data   = _json_body()
    folder = _my_folder(data.get("folder"))
    key    = str(data.get("key") or "").strip()
    item   = store.load_review(folder).get(key) if folder else None
    if not item:
        return jsonify({"error": "That question is not on your review list."}), 404
    orig = item.get("question") or {}
    answer = orig.get("model_answer") or orig.get("answer") or ""
    if orig.get("type") == "mc" and orig.get("choices"):
        try:
            answer = orig["choices"][orig["correct_index"]]
        except Exception:
            pass
    elif orig.get("type") == "tf":
        answer = "True" if orig.get("correct_answer") else "False"
    try:
        q = NoteGenerator(jwt_token=state["jwt_token"]).generate_variant(
            str(orig.get("question") or key)[:1500], str(answer)[:3000], orig.get("type", ""),
            context=str(data.get("context") or "")[:4000],
            avoid=item.get("versions", [])[-10:],
        )
    except Exception as e:
        return jsonify({"error": str(e), "reason": getattr(e, "reason", "")}), 502
    return jsonify({"item": store.review_set_variant(folder, key, q)})


@app.route("/api/review/due", methods=["GET"])
def review_due():
    """Lectures with review questions due today, for the home screen card."""
    scoped = load_user_history()
    counts = store.review_due_counts([e.get("folder", "") for _, e in scoped])
    out = []
    for i, (_, e) in enumerate(scoped):
        n = counts.get(e.get("folder", ""))
        if n:
            out.append({"index": i, "name": e.get("name", "Lecture"), "due": n})
    return jsonify({"lectures": out, "total": sum(x["due"] for x in out)})

@app.route("/api/classes", methods=["GET", "POST"])
def classes_route():
    email = current_email()
    if not email:
        return jsonify([]) if request.method == "GET" else (jsonify({"error": "Not signed in"}), 401)

    if request.method == "GET":
        return jsonify(store.load_classes(email))

    data = request.get_json() or {}
    name = (data.get("name") or "").strip()
    if not name:
        return jsonify({"error": "Class needs a name"}), 400

    return jsonify(store.create_class(email, name, data.get("days"), data.get("times")))


@app.route("/api/classes/<class_id>", methods=["PATCH", "DELETE"])
def class_detail(class_id):
    email = current_email()
    if not email:
        return jsonify({"error": "Not signed in"}), 401

    if request.method == "DELETE":
        if not store.delete_class(email, class_id):
            return jsonify({"error": "Class not found"}), 404
        # Lectures survive — they just become unassigned.
        history = load_history()
        for e in history:
            if e.get("class_id") == class_id:
                e["class_id"] = None
        save_history(history)
        return jsonify({"ok": True})

    data    = request.get_json() or {}
    updated = store.update_class(email, class_id, **data)
    if not updated:
        return jsonify({"error": "Class not found"}), 404
    return jsonify(updated)


@app.route("/api/classes/merge", methods=["POST"])
def merge_classes_route():
    """Fold one class into another and repoint its lectures."""
    email = current_email()
    if not email:
        return jsonify({"error": "Not signed in"}), 401

    data   = request.get_json() or {}
    keep   = data.get("keep_id")
    absorb = data.get("absorb_id")

    if not store.merge_classes(email, keep, absorb):
        return jsonify({"error": "Could not merge those classes"}), 400

    history = load_history()
    for e in history:
        if e.get("class_id") == absorb:
            e["class_id"] = keep
    save_history(history)
    return jsonify({"ok": True})


@app.route("/api/lecture/<int:index>/class", methods=["POST"])
def assign_class(index):
    """Assign (or clear) the class a lecture belongs to."""
    scoped = load_user_history()
    if index < 0 or index >= len(scoped):
        return jsonify({"error": "Entry not found"}), 404

    full_index = scoped[index][0]
    history    = load_history()
    history[full_index]["class_id"] = (request.get_json() or {}).get("class_id")
    save_history(history)
    return jsonify({"ok": True})


def _read_flashcards(folder):
    """Pull the flashcard text out of a lecture folder, header stripped."""
    path = os.path.join(folder, "flashcards.txt")
    if not os.path.exists(path):
        return ""
    try:
        with open(path, "r", encoding="utf-8") as f:
            content = f.read()
        lines = content.split("\n")
        return "\n".join(lines[2:]).strip() if len(lines) > 2 else content.strip()
    except Exception:
        return ""


@app.route("/api/cram/build", methods=["POST"])
@counts_as_busy
def build_cram():
    """
    Build (or top up) the question pool for a set of lectures.

    Cached per class so a second cram session doesn't pay to regenerate.
    When new lectures have been recorded since, only those are generated
    and merged into the existing pool.
    """
    data      = request.get_json() or {}
    indices   = data.get("lectures", [])
    class_id  = data.get("class_id") or "_adhoc"
    minutes   = int(data.get("minutes", 15))
    # A small opening batch returns in a few seconds so the student can
    # start while the full set generates behind them.
    quick     = bool(data.get("quick"))

    scoped = load_user_history()
    chosen = [scoped[i] for i in indices if 0 <= i < len(scoped)]
    if not chosen:
        return jsonify({"error": "No lectures selected"}), 400

    # Roughly two questions per minute, capped so one session can't
    # generate an unusable wall of questions.
    want = max(10, min(minutes * 2, 60))

    # Opening batch: pull questions already saved on disk from previous
    # practice tests. No API call, no wait — the session starts instantly
    # and the generated set catches up behind it.
    if quick:
        opening = []
        for _, entry in chosen:
            folder = entry.get("folder", "")
            path   = os.path.join(folder, "practice_test.json")
            if not os.path.exists(path):
                continue
            try:
                with open(path, "r", encoding="utf-8") as f:
                    saved = json.load(f)
                for q in saved.get("questions", []):
                    # Open-ended needs Claude to grade — not usable here
                    if q.get("type") in ("mc", "tf"):
                        q["lecture"] = entry.get("name", "Lecture")
                        opening.append(q)
            except Exception:
                continue

        # No saved tests for these lectures — fall back to flashcards,
        # which every lecture always has. Recall-style warm-up questions
        # instead of an empty wait.
        if not opening:
            for _, entry in chosen:
                cards = _read_flashcards(entry.get("folder", ""))
                if not cards:
                    continue
                q_text = None
                for line in cards.split("\n"):
                    line = line.strip()
                    if line.startswith("Q:"):
                        q_text = line[2:].strip()
                    elif line.startswith("A:") and q_text:
                        opening.append({
                            "type":     "recall",
                            "question": q_text,
                            "answer":   line[2:].strip(),
                            "lecture":  entry.get("name", "Lecture"),
                        })
                        q_text = None

        random.shuffle(opening)
        return jsonify({"questions": opening[:12], "quick": True, "cached": True})

    cached       = store.load_cram(class_id)
    have_folders = set(cached.get("lectures", [])) if cached else set()

    # Newest first — recent material is least consolidated
    chosen = sorted(chosen, key=lambda t: t[1].get("started_at", ""), reverse=True)

    new_lectures = []
    for _, entry in chosen:
        folder = entry.get("folder", "")
        if folder in have_folders:
            continue
        cards = _read_flashcards(folder)
        if cards:
            new_lectures.append({
                "folder":     folder,
                "title":      entry.get("name", "Lecture"),
                "flashcards": cards,
            })

    # A ceiling only, not a target — the prompt tells Claude to stop when
    # it runs out of distinct facts, so this just prevents an absurd ask
    # when a student picks 40 lectures for a 15-minute session.
    available = sum(l["flashcards"].count("Q:") for l in new_lectures)
    if available:
        want = min(want, available * 3)



    # Everything already generated — serve the cache
    if not new_lectures and cached:
        return jsonify({"questions": cached.get("questions", []), "cached": True})

    if not new_lectures:
        return jsonify({"error": "These lectures have no flashcards to build from"}), 400

    # Cap per the 40-lecture limit
    new_lectures = new_lectures[:40]

    try:
        result = NoteGenerator(jwt_token=state["jwt_token"]).generate_cram(
            [{"title": l["title"], "flashcards": l["flashcards"]} for l in new_lectures],
            count=want,
        )
    except Exception as e:
        reason = getattr(e, "reason", "")
        msg = str(e).lower()
        if not reason and ("connection" in msg or "resolve" in msg or "timed out" in msg):
            reason = "offline"
        return jsonify({"error": str(e), "reason": reason}), 502

    questions = result.get("questions", [])
    folders   = [l["folder"] for l in new_lectures]

    if quick:
        return jsonify({"questions": questions, "cached": False, "quick": True})

    if cached:
        store.merge_cram(class_id, questions, folders)
        pool = store.load_cram(class_id).get("questions", [])
    else:
        store.save_cram(class_id, questions, folders)
        pool = questions

    return jsonify({"questions": pool, "cached": False})


@app.route("/api/feedback", methods=["POST"])
def send_feedback():
    """
    Forward a feature suggestion to the support inbox via the website's
    existing contact endpoint — no new mail plumbing needed.
    """
    message = (request.get_json() or {}).get("message", "").strip()
    if not message:
        return jsonify({"error": "Message is empty"}), 400
    if len(message) > 4000:
        return jsonify({"error": "That message is too long"}), 400

    # Crude per-process rate limit. An open message endpoint in a desktop
    # app will get spammed eventually.
    now  = datetime.now().timestamp()
    last = state.get("last_feedback_at", 0)
    if now - last < 30:
        return jsonify({"error": "Give it a moment before sending another"}), 429

    email   = current_email() or "unknown"
    version = "1.2.9"

    try:
        resp = requests.post(
            f"{WEBSITE_URL}/api/contact",
            json={
                "name":    "In-app suggestion",
                "email":   email,
                "subject": "Feature request (in-app)",
                # Version included automatically — "this is broken" is far
                # more useful with a build number attached.
                "message": f"{message}\n\n---\nApp version: {version}",
            },
            timeout=20,
        )
        if resp.status_code >= 400:
            return jsonify({"error": "Could not send right now"}), 502
    except requests.exceptions.RequestException:
        return jsonify({"error": "No internet connection"}), 503
    except Exception:
        return jsonify({"error": "Could not send right now"}), 502

    state["last_feedback_at"] = now
    return jsonify({"ok": True})



# ── Practice test, made in the background ─────────────────────
# Once a lecture's notes are on screen, its practice test is made
# quietly in the background, so the Practice Test tab (and sharing)
# is ready without the student waiting for it. Notes are never slowed
# down: this only starts after they've been saved.
_test_jobs      = {}                 # folder -> threading.Event (set when done)
_test_by_text   = {}                 # transcript hash -> folder
_test_jobs_lock = threading.Lock()


def _transcript_key(transcript):
    import hashlib
    return hashlib.sha1(" ".join((transcript or "").split()).encode("utf-8")).hexdigest()


def _write_test(folder, result):
    path = os.path.join(folder, "practice_test.json")
    tmp  = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(result, f, indent=2)
    os.replace(tmp, path)


def notes_questions(folder):
    """The "Q: ..." practice questions the study-guide notes already ask.
    The practice test is told to skip these so the two never repeat."""
    import re as _re
    try:
        with open(os.path.join(folder or "", "notes.txt"), encoding="utf-8") as f:
            notes = f.read()
    except Exception:
        return []
    out = [m.group(1).replace("**", "").strip()[:300]
           for m in _re.finditer(r"^\s*Q[:.]\s*(.+)$", notes, _re.M)]
    return [q for q in out if q][:30]


_slides_notes_lock = threading.Lock()


def _slides_into_notes(folder, results=None, only_once=False):
    """
    A PowerPoint/PDF lecture: put every slide picture into the fresh notes.
    only_once: for a lecture opened later; skipped when it was done before,
    and the student's own edits stay theirs.
    """
    try:
        with _slides_notes_lock:
            if only_once and (slides.info(folder).get("in_notes")
                              or not os.path.exists(os.path.join(folder, "notes.txt"))):
                return
            deck = slides.load(folder)
            slides.mark_in_notes(folder)
            if deck:
                new = notes_edit.add_slides_to_notes(
                    folder, deck, notes_edit.read_body(folder, "notes.txt"), fresh=not only_once)
                if results is not None:
                    results["notes"] = new
    except Exception as e:
        print(f"[slides] could not add slide pictures to the notes: {e}")


def prefetch_practice_test(folder, transcript):
    """Start making this lecture's practice test in the background."""
    transcript = (transcript or "").strip()
    if not folder or not transcript:
        return
    if os.path.exists(os.path.join(folder, "practice_test.json")):
        return
    with _test_jobs_lock:
        _test_by_text[_transcript_key(transcript)] = folder
        if folder in _test_jobs:
            return                       # already being made
        done = threading.Event()
        _test_jobs[folder] = done
    jwt = state.get("jwt_token", "")

    def run():
        try:
            result = NoteGenerator(jwt_token=jwt).generate_practice_test(
                transcript, notes_questions(folder))
            if result.get("questions"):
                _write_test(folder, result)
        except Exception as e:
            # No harm done: the tab makes the test when it's opened instead.
            print(f"[practice-test] background build failed: {e}", flush=True)
        finally:
            done.set()
            with _test_jobs_lock:
                _test_jobs.pop(folder, None)

    threading.Thread(target=run, daemon=True).start()


def wait_for_background_test(folder, timeout=90):
    """If the test for this folder is being made right now, wait for it."""
    with _test_jobs_lock:
        done = _test_jobs.get(folder)
    if done:
        done.wait(timeout)


app.config["QN_WAIT_TEST"] = wait_for_background_test
app.config["QN_NOTES_QUESTIONS"] = notes_questions


@app.route("/api/practice-test", methods=["POST"])
@counts_as_busy
def practice_test():
    """
    Generate a practice test, or return the saved one.

    Tests are written to the lecture folder so reopening a lecture
    doesn't pay to regenerate the same questions — and so Cram can
    reuse them instantly.
    """
    data       = request.get_json() or {}
    transcript = data.get("transcript", "").strip()
    index      = data.get("index")

    folder = ""
    if index is not None:
        scoped = load_user_history()
        if 0 <= index < len(scoped):
            folder = scoped[index][1].get("folder", "")

    # A just-recorded lecture may not have an index yet: find its folder
    # through the background test that was started for its transcript.
    if not folder and transcript:
        with _test_jobs_lock:
            folder = _test_by_text.get(_transcript_key(transcript), "")

    # The background test is still being made? Wait for it rather than
    # paying for the same test twice.
    if folder and not data.get("force"):
        wait_for_background_test(folder)

    # Serve the saved test if we already have one
    if folder:
        saved = os.path.join(folder, "practice_test.json")
        if os.path.exists(saved) and not data.get("force"):
            try:
                with open(saved, "r", encoding="utf-8") as f:
                    return jsonify(json.load(f))
            except Exception:
                pass

    if not transcript:
        return jsonify({"error": "No transcript provided"}), 400

    try:
        avoid  = [str(q)[:300] for q in (data.get("avoid") or []) if str(q).strip()][:30]
        result = NoteGenerator(jwt_token=state["jwt_token"]).generate_practice_test(transcript, avoid)
    except Exception as e:
        reason = getattr(e, "reason", "")
        return jsonify({"error": str(e), "reason": reason}), 502

    # Persist for next time
    if folder and result.get("questions"):
        try:
            with open(os.path.join(folder, "practice_test.json"), "w", encoding="utf-8") as f:
                json.dump(result, f, indent=2)
        except Exception:
            pass

    return jsonify(result)


@app.route("/api/rate-answer", methods=["POST"])
@counts_as_busy
def rate_answer():
    data = request.get_json()
    import requests as req
    from note_generator import SERVER_URL
    try:
        response = req.post(
            f"{SERVER_URL}/rate-answer",
            headers={"Content-Type": "application/json",
                     "X-Auth-Token": state.get("jwt_token", "")},
            json=data,
            timeout=30,
        )
        return jsonify(response.json())
    except req.exceptions.Timeout:
        # reason codes let the UI say something human instead of printing
        # a urllib3 connection dump at the student
        return jsonify({"error": "The server took too long to respond.",
                        "reason": "timeout"}), 504
    except req.exceptions.RequestException:
        return jsonify({"error": "No internet connection.",
                        "reason": "offline"}), 503
    except Exception as e:
        return jsonify({"error": str(e), "reason": ""}), 500


@app.route("/api/stop", methods=["POST"])
def stop_recording():
    state["recording"]  = False
    state["paused"]     = False
    state["generating"] = True
    state["status"]     = "Generating your study materials..."

    if state["recorder"]:
        state["recorder"].stop_flag.set()

    duration_mins = int(
        (datetime.now() - state["record_start"]).total_seconds() / 60
    ) if state["record_start"] else 0

    def generate():
        try:
            transcript = _build_transcript().strip()
            if not transcript:
                state["status"]     = "No speech detected. Try again."
                state["generating"] = False
                return

            try:
                results       = NoteGenerator(jwt_token=state["jwt_token"]).generate(transcript)
            except Exception as gen_err:
                # Generation failed (no internet, website down, or access blocked).
                # Never lose the lecture — save the raw transcript as "ungenerated"
                # so the user can generate notes later from the history list.
                _save_ungenerated(transcript, duration_mins, str(gen_err))
                if getattr(gen_err, "reason", "") == "limit":
                    # The server's message already says the lecture is safe
                    # and when notes come back
                    state["status"] = str(gen_err)
                return

            output_folder = OutputSaver().save(results, transcript)

            # Save transcript to results so UI can show it
            results["transcript"] = transcript

            # Use Claude's generated title
            name = results.get("title", "").strip()
            if not name:
                name = f"Lecture {datetime.now().strftime('%b %d')}"

            entry = {
                "name":     name,
                "date":     datetime.now().strftime("%b %d, %Y"),
                "duration": f"{duration_mins} min",
                "folder":   output_folder,
                "status":     "generated",
                "email":      (state.get("email") or "").strip().lower(),
                "started_at": state.get("started_at", ""),
                "class_id":   None,
            }
            history = load_history()
            history.append(entry)
            save_history(history)

            state["results"]    = {**results, "entry": entry}
            state["generating"] = False
            state["status"]     = "Done!"
            prefetch_practice_test(output_folder, transcript)

        except Exception as e:
            state["status"]     = f"Error: {e}"
            state["generating"] = False

    threading.Thread(target=generate, daemon=True).start()
    return jsonify({"ok": True})


def _save_ungenerated(transcript, duration_mins, reason="", extra=None, name=None, folder=None, duration=None):
    """
    Save a lecture that couldn't be generated (offline, website down,
    or access blocked). The raw transcript is preserved so the user
    can generate notes later. Shows up in history marked 'ungenerated'.
    """
    try:
        results = {
            "title":      "",
            "notes":      "",
            "flashcards": "",
            "summary":    "",
            "transcript": transcript,
        }
        output_folder = OutputSaver().save(results, transcript, folder=folder)

        name = name or f"Lecture {datetime.now().strftime('%b %d')}"
        entry = {
            "name":     name,
            "date":     datetime.now().strftime("%b %d, %Y"),
            "duration": duration or f"{duration_mins} min",
            "folder":   output_folder,
            "status":     "ungenerated",
            "email":      (state.get("email") or "").strip().lower(),
            "started_at": state.get("started_at", ""),
            "class_id":   None,
            **(extra or {}),
        }
        history = load_history()
        history.append(entry)
        save_history(history)

        state["results"]    = None
        state["generating"] = False
        state["status"]     = "Saved. Couldn't generate notes right now — your lecture is safe in your recordings and you can generate it later."
    except Exception as e:
        state["status"]     = f"Error saving lecture: {e}"
        state["generating"] = False


# ── Upload a file (slides, docs, PDFs, audio) ──────────────────
def _new_lecture_folder():
    """A fresh folder for an upload. Uses seconds plus a random tag so two
    uploads in the same minute never overwrite each other."""
    stamp = datetime.now().strftime("%Y-%m-%d_%H-%M-%S")
    return os.path.join(OutputSaver().base_folder,
                        f"lecture_{stamp}_{uuid.uuid4().hex[:4]}")


@app.route("/api/upload/types")
def upload_types():
    """The file picker's accept list, so the HTML never drifts from Python."""
    return jsonify({"accept": ",".join(file_import.ALL_TYPES)})


@app.route("/api/upload", methods=["POST"])
def upload_file():
    if state["recording"] or state["generating"]:
        return jsonify({"error": "Please wait until the current lecture is finished."}), 409
    if not state.get("jwt_token"):
        return jsonify({"error": "Please log in first."}), 401

    f = request.files.get("file")
    if not f or not f.filename:
        return jsonify({"error": "No file was chosen."}), 400

    filename = os.path.basename(f.filename)
    try:
        kind = file_import.file_kind(filename)
    except file_import.ImportError_ as e:
        return jsonify({"error": str(e)}), 400

    if kind == "audio" and state["transcriber"] is None:
        return jsonify({"error": "Whisper is still loading, please wait a moment and try again."}), 503

    # Save to a temp file first. The original stays where the student keeps it.
    tmp_dir = os.path.join(OCTIS_DATA_DIR, "upload_tmp")
    os.makedirs(tmp_dir, exist_ok=True)
    ext      = os.path.splitext(filename)[1].lower()
    fd, tmp_path = tempfile.mkstemp(suffix=ext, dir=tmp_dir)
    os.close(fd)
    f.save(tmp_path)

    state["generating"] = True
    state["results"]    = None
    state["started_at"] = datetime.now().isoformat(timespec="seconds")
    state["status"]     = "Reading your file..."
    jwt   = state["jwt_token"]
    email = (state.get("email") or "").strip().lower()

    def work():
        try:
            _process_upload(tmp_path, filename, kind, jwt, email)
        except file_import.ImportError_ as e:
            state["status"]     = f"Error: {e}"
            state["generating"] = False
        except Exception as e:
            state["status"]     = f"Error: {e}"
            state["generating"] = False
        finally:
            try:
                os.remove(tmp_path)
            except OSError:
                pass

    threading.Thread(target=work, daemon=True).start()
    return jsonify({"ok": True, "kind": kind})


RETRY_WAITS = (5, 15, 30)          # quick retries, in seconds, before giving up


def _generate_with_retries(generate):
    """Calls the AI server, retrying a few times if the connection dropped.
    Limit and access errors are not retried: trying again won't help."""
    for attempt, wait in enumerate((0,) + RETRY_WAITS):
        if wait:
            state["status"] = (f"Couldn't reach the Quick Notes server. "
                               f"Trying again in {wait} seconds...")
            time.sleep(wait)
            state["status"] = "Generating your study materials..."
        try:
            return generate()
        except Exception as e:
            if getattr(e, "reason", "") not in ("offline", "timeout") \
                    or attempt == len(RETRY_WAITS):
                raise


def _keep_trying(folder, generate, every=120, tries=30):
    """Background retry for an upload saved as 'not generated' because the
    server couldn't be reached. Tries every 2 minutes for an hour."""
    for _ in range(tries):
        time.sleep(every)
        history = load_history()
        idx = next((i for i, e in enumerate(history) if e.get("folder") == folder), None)
        if idx is None or history[idx].get("status") != "ungenerated":
            return                          # deleted, or the student generated it
        try:
            results = generate()
        except Exception as e:
            if getattr(e, "reason", "") in ("offline", "timeout"):
                continue
            return                          # limit or access problem: stop
        transcript = _read_saved_transcript(folder)
        OutputSaver().save(results, transcript, folder=folder)
        _slides_into_notes(folder)
        prefetch_practice_test(folder, transcript)
        history = load_history()            # re-read: it may have changed
        idx = next((i for i, e in enumerate(history) if e.get("folder") == folder), None)
        if idx is None:
            return
        entry = history[idx]
        entry["name"]   = results.get("title", "").strip() or entry.get("name", "Lecture")
        entry["status"] = "generated"
        history[idx] = entry
        save_history(history)
        return


def _read_saved_transcript(folder):
    try:
        with open(os.path.join(folder, "transcript.txt"), "r", encoding="utf-8") as f:
            lines = f.read().split("\n")
        return "\n".join(lines[2:]).strip()
    except OSError:
        return ""


def _process_upload(path, filename, kind, jwt, email):
    folder = _new_lecture_folder()
    extra  = {"source": kind, "filename": filename}

    if kind == "audio":
        def progress(done, total):
            state["status"] = (f"Turning your audio into text on this computer: "
                               f"{done} of {total} min done...")
        state["status"] = "Turning your audio into text on this computer..."
        text, minutes   = file_import.transcribe_audio(
            path, state["transcriber"].model, on_progress=progress)
        duration = f"{minutes} min"
        state["status"] = "Generating your study materials..."
        generate = lambda: NoteGenerator(jwt_token=jwt).generate(text)
    else:
        text      = file_import.extract_text(path, filename)
        doc_kind  = file_import.doc_label(filename)
        # Slides tab: keep every slide as a picture, plus diagram cards from
        # labelled diagrams. Free and on this PC; never stops the notes.
        if os.path.splitext(filename)[1].lower() in (".pptx", ".pdf"):
            def slide_progress(done, total):
                if total:
                    state["status"] = f"Saving your slides: {done} of {total}..."
            state["status"] = "Saving your slides..."
            try:
                os.makedirs(folder, exist_ok=True)
                if slides.extract(path, filename, folder, slide_progress):
                    extra["slides"] = True
                    diagrams.auto_from_slides(folder)
            except Exception as e:
                print(f"[slides] skipped: {e}")
        pages     = max(1, -(-len(text) // 3000))       # same count as the server
        duration  = f"{pages} page" + ("s" if pages != 1 else "")
        extra["doc_kind"] = doc_kind
        state["status"]   = f"Generating your study materials from {pages} " \
                            f"page{'s' if pages != 1 else ''}..."
        generate = lambda: NoteGenerator(jwt_token=jwt).generate_document(text, doc_kind)

    try:
        results = _generate_with_retries(generate)
    except Exception as gen_err:
        reason = getattr(gen_err, "reason", "")
        if kind == "document" and reason == "limit":
            # Too many pages, or out of pages this month. Nothing to keep.
            import shutil
            shutil.rmtree(folder, ignore_errors=True)    # slides saved above
            state["status"]     = f"Error: {gen_err}"
            state["generating"] = False
            return
        # Never lose a transcribed recording: save it, and if it was only a
        # connection problem, keep trying in the background so the student
        # doesn't have to press Generate themselves.
        _save_ungenerated(text, 0, str(gen_err), extra=extra,
                          folder=folder, duration=duration)
        if reason == "limit":
            state["status"] = str(gen_err)
        elif reason in ("offline", "timeout"):
            state["status"] = ("Saved. Quick Notes can't reach its server right now, so it "
                               "will keep trying for the next hour and make your notes "
                               "as soon as it connects.")
            threading.Thread(target=_keep_trying, args=(folder, generate),
                             daemon=True).start()
        return

    OutputSaver().save(results, text, folder=folder)
    results["transcript"] = text
    # Every slide picture goes into the notes, under the section it matches
    _slides_into_notes(folder, results)
    prefetch_practice_test(folder, text)

    entry = {
        "name":       results.get("title", "").strip() or f"Lecture {datetime.now().strftime('%b %d')}",
        "date":       datetime.now().strftime("%b %d, %Y"),
        "duration":   duration,
        "folder":     folder,
        "status":     "generated",
        "email":      email,
        "started_at": state.get("started_at", ""),
        "class_id":   None,
        **extra,
    }
    history = load_history()
    history.append(entry)
    save_history(history)

    state["results"]    = {**results, "entry": entry}
    state["generating"] = False
    state["status"]     = "Done!"


# ── Launch ─────────────────────────────────────────────────────
if __name__ == "__main__":
    app.run(debug=False, port=5000, use_reloader=False)
