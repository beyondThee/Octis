"""
shared_notes.py
===============
The app side of note sharing. The shared copies live on the Quick Notes
server (see the server's sharing.py); this file is the bridge between the
app's screens and that server.

What gets shared: the lecture's notes, flashcards, summary and practice
test (made at share time if the owner never opened one, so classmates
always get it). Never the recording and never the full transcript.

Owner side
- Share a lecture with classmates by email. It's a one-time send: each
  Share sends the lecture as it is right now. Later edits don't follow.
- A lecture that was shared remembers its server id in the lecture list
  (entry["share_id"]), so sharing it again reuses the same shared copy.

Shared-person side
- "Shared with me" list, open a shared lecture, "Add to my lectures"
  (a normal local copy, so flashcards, practice tests and cram all work),
  remove it from the list, block the sender, or report it.
"""

import json
import os
import re
import threading
from datetime import datetime

from flask import jsonify, request

from note_generator import NoteGenerator, GenerateError
from output_saver import OutputSaver
from notes_edit import strip_images


def _read_body(folder, name):
    """A lecture file's text without the 2-line header output_saver writes."""
    path = os.path.join(folder or "", name)
    if not os.path.exists(path):
        return ""
    try:
        with open(path, "r", encoding="utf-8") as f:
            lines = f.read().split("\n")
        return "\n".join(lines[2:]).strip() if len(lines) > 2 else ""
    except Exception:
        return ""


def _read_test(folder):
    """The saved practice test as JSON text, or "" if there isn't a good one."""
    path = os.path.join(folder or "", "practice_test.json")
    try:
        with open(path, "r", encoding="utf-8") as f:
            data = json.load(f)
        return json.dumps(data) if data.get("questions") else ""
    except Exception:
        return ""


def register(app, state, load_user_history, load_history, save_history, load_classes):
    """Add the /api/share... and /api/shared... routes to the app."""

    def server():
        return NoteGenerator(jwt_token=state.get("jwt_token", ""))

    def me():
        return (state.get("email") or "").strip().lower()

    def fail(e):
        """Turn a server error into the same shape the other screens use."""
        reason = getattr(e, "reason", "")
        code = 503 if reason in ("offline", "timeout") else 400
        msg = str(e)
        if reason in ("offline", "timeout"):
            msg = "No internet connection right now. Sharing needs the internet."
        elif reason == "access":
            msg = "Your subscription or trial has ended, or you need to sign in again."
        return jsonify({"error": msg, "reason": reason}), code

    # One share at a time per lecture. Without this, two quick clicks
    # (or the QR box and Send at the same moment) each made their own
    # shared copy and paid for their own practice test.
    locks = {}
    locks_guard = threading.Lock()

    def share_lock(entry):
        key = entry.get("folder", "") or entry.get("name", "")
        with locks_guard:
            return locks.setdefault(key, threading.Lock())

    def lecture(index):
        scoped = load_user_history()
        if index < 0 or index >= len(scoped):
            return None, None
        return scoped[index]

    def note_payload(entry):
        """The parts of a lecture that get shared."""
        folder = entry.get("folder", "")
        cls = next((c for c in load_classes(me()) if c.get("id") == entry.get("class_id")), None)
        return {
            "title":        entry.get("name") or "Lecture",
            "class_name":   cls.get("name", "") if cls else "",
            "lecture_date": entry.get("date", ""),
            # Pictures stay on the owner's PC (the server only takes text)
            "notes":        strip_images(_read_body(folder, "notes.txt")),
            "flashcards":   _read_body(folder, "flashcards.txt"),
            "summary":      _read_body(folder, "summary.txt"),
            "practice_test": _read_test(folder),
        }

    def make_test_if_missing(entry):
        """
        Classmates should always get the practice test, even if the owner
        never opened it. Make it now from the transcript and save it for
        the owner too. The same transcript already counted toward the
        owner's limits when the notes were made, so this is normally free.
        If it fails, sharing still goes ahead; the classmate's app then
        makes a test from the notes when they open the Practice Test tab.
        """
        folder = entry.get("folder", "")
        waiter = app.config.get("QN_WAIT_TEST")
        if waiter:
            waiter(folder)              # the app may be making it right now
        if _read_test(folder):
            return
        transcript = _read_body(folder, "transcript.txt")
        if not transcript:
            return
        try:
            avoid_fn = app.config.get("QN_NOTES_QUESTIONS")
            result = server().generate_practice_test(
                transcript, avoid_fn(folder) if avoid_fn else None)
        except Exception as e:
            print(f"[share] could not make the practice test: {e}", flush=True)
            return
        if result.get("questions"):
            try:
                with open(os.path.join(folder, "practice_test.json"), "w", encoding="utf-8") as f:
                    json.dump(result, f, indent=2)
            except Exception:
                pass

    def set_entry_field(full_index, key, value):
        history = load_history()
        if 0 <= full_index < len(history):
            if value is None:
                history[full_index].pop(key, None)
            else:
                history[full_index][key] = value
            save_history(history)

    # ── Owner side ─────────────────────────────────────────────
    @app.route("/api/share/lecture/<int:index>", methods=["GET", "POST"])
    def share_lecture(index):
        full_index, entry = lecture(index)
        if entry is None:
            return jsonify({"error": "Lecture not found"}), 404
        if entry.get("shared_by"):
            return jsonify({"error": "This lecture was shared with you, so it can't be "
                                     "shared again."}), 400
        share_id = entry.get("share_id")

        if request.method == "GET":
            if not share_id:
                return jsonify({"shared": False, "members": []})
            try:
                data = server().share_members(share_id)
            except GenerateError as e:
                if "wasn't found" in str(e):
                    set_entry_field(full_index, "share_id", None)
                    return jsonify({"shared": False, "members": []})
                return fail(e)
            return jsonify({"shared": True, "members": data.get("members", []),
                            "link": data.get("link")})

        if entry.get("status") == "ungenerated":
            return jsonify({"error": "Generate this lecture's notes first, then share it."}), 400
        emails = [e for e in re.split(r"[\s,;]+", (request.get_json() or {}).get("emails", "")) if e]
        with share_lock(entry):
            full_index, entry = lecture(index)      # re-read: another click may have shared it
            if entry is None:
                return jsonify({"error": "Lecture not found"}), 404
            return _share_now(full_index, entry, emails)

    def _share_now(full_index, entry, emails):
        share_id = entry.get("share_id")
        make_test_if_missing(entry)
        try:
            data = server().share(note_payload(entry), emails, note_id=share_id)
        except GenerateError as e:
            if share_id and "wasn't found" in str(e):
                # The old shared copy is gone (stopped on another computer). Start fresh.
                set_entry_field(full_index, "share_id", None)
                try:
                    data = server().share(note_payload(entry), emails)
                except GenerateError as e2:
                    return fail(e2)
            else:
                return fail(e)
        set_entry_field(full_index, "share_id", data["note"]["id"])
        return jsonify({"shared": True, "members": data.get("members", []),
                        "added": data.get("added", []), "skipped": data.get("skipped", [])})

    @app.route("/api/share/lecture/<int:index>/link", methods=["POST", "DELETE"])
    def share_link(index):
        """
        Copy link / QR code. POST makes sure the lecture has a shared copy
        (without emailing anyone), then returns its link. DELETE turns the
        link off.
        """
        full_index, entry = lecture(index)
        if entry is None:
            return jsonify({"error": "Lecture not found"}), 404
        if entry.get("shared_by"):
            return jsonify({"error": "This lecture was shared with you, so it can't be "
                                     "shared again."}), 400
        share_id = entry.get("share_id")

        if request.method == "DELETE":
            if share_id:
                try:
                    server().share_link_stop(share_id)
                except GenerateError as e:
                    if "wasn't found" not in str(e):
                        return fail(e)
            return jsonify({"link": None})

        if entry.get("status") == "ungenerated":
            return jsonify({"error": "Generate this lecture's notes first, then share it."}), 400
        with share_lock(entry):
            full_index, entry = lecture(index)      # re-read: another click may have shared it
            if entry is None:
                return jsonify({"error": "Lecture not found"}), 404
            return _link_now(full_index, entry)

    def _link_now(full_index, entry):
        share_id = entry.get("share_id")
        make_test_if_missing(entry)
        try:
            data = server().share(note_payload(entry), [], note_id=share_id)
        except GenerateError as e:
            if share_id and "wasn't found" in str(e):
                set_entry_field(full_index, "share_id", None)
                try:
                    data = server().share(note_payload(entry), [])
                except GenerateError as e2:
                    return fail(e2)
            else:
                return fail(e)
        share_id = data["note"]["id"]
        set_entry_field(full_index, "share_id", share_id)
        try:
            link = server().share_link(share_id).get("link")
        except GenerateError as e:
            return fail(e)
        return jsonify({"link": link})

    @app.route("/api/share/lecture/<int:index>/remove", methods=["POST"])
    def share_remove(index):
        full_index, entry = lecture(index)
        if entry is None or not entry.get("share_id"):
            return jsonify({"error": "Lecture not found"}), 404
        email = (request.get_json() or {}).get("email", "")
        try:
            server().share_remove(entry["share_id"], email)
            data = server().share_members(entry["share_id"])
        except GenerateError as e:
            return fail(e)
        return jsonify({"shared": True, "members": data.get("members", [])})

    @app.route("/api/share/lecture/<int:index>/stop", methods=["POST"])
    def share_stop(index):
        full_index, entry = lecture(index)
        if entry is None:
            return jsonify({"error": "Lecture not found"}), 404
        if entry.get("share_id"):
            try:
                server().share_stop(entry["share_id"])
            except GenerateError as e:
                if "wasn't found" not in str(e):
                    return fail(e)
        set_entry_field(full_index, "share_id", None)
        return jsonify({"shared": False, "members": []})

    # ── Shared-person side ─────────────────────────────────────
    def saved_copies():
        """note id -> local list index, for shared lectures already added."""
        return {e.get("shared_from"): i for i, (_, e) in enumerate(load_user_history())
                if e.get("shared_from")}

    @app.route("/api/shared")
    def shared_list():
        try:
            notes = server().shared_with_me().get("notes", [])
        except GenerateError as e:
            return fail(e)
        saved = saved_copies()
        for n in notes:
            n["saved_index"] = saved.get(n["id"])
        return jsonify({"notes": notes})

    @app.route("/api/shared/<note_id>")
    def shared_open(note_id):
        try:
            note = server().share_open(note_id)
        except GenerateError as e:
            return fail(e)
        note["saved_index"] = saved_copies().get(note_id)
        return jsonify(note)

    @app.route("/api/shared/<note_id>/save", methods=["POST"])
    def shared_save(note_id):
        """Add a shared lecture to my own list as a normal local copy."""
        existing = saved_copies().get(note_id)
        if existing is not None:
            return jsonify({"index": existing})
        try:
            note = server().share_open(note_id)
        except GenerateError as e:
            return fail(e)
        stamp = datetime.now().strftime("%Y-%m-%d_%H-%M-%S")
        folder = os.path.join(OutputSaver().base_folder, f"shared_{stamp}_{note_id[:8]}")
        OutputSaver().save({"notes": note.get("notes", ""),
                            "flashcards": note.get("flashcards", ""),
                            "summary": note.get("summary", "")},
                           "", folder=folder)
        try:
            test = json.loads(note.get("practice_test") or "{}")
            if test.get("questions"):
                with open(os.path.join(folder, "practice_test.json"), "w", encoding="utf-8") as f:
                    json.dump(test, f, indent=2)
        except Exception:
            pass   # no test in the share: the app makes one from the notes
        history = load_history()
        history.append({
            "name":        note.get("title") or "Shared lecture",
            "date":        note.get("lecture_date") or datetime.now().strftime("%b %d, %Y"),
            "duration":    "Shared",
            "folder":      folder,
            "status":      "generated",
            "email":       me(),
            "class_id":    None,
            "shared_from": note_id,
            "shared_by":   note.get("owner", ""),
            "saved_at":    datetime.now().isoformat(timespec="seconds"),
        })
        save_history(history)
        return jsonify({"index": len(load_user_history()) - 1})

    @app.route("/api/shared/<note_id>/remove", methods=["POST"])
    def shared_remove(note_id):
        try:
            server().share_remove(note_id)
        except GenerateError as e:
            if "wasn't found" not in str(e):
                return fail(e)
        return jsonify({"ok": True})

    @app.route("/api/shared/<note_id>/block", methods=["POST"])
    def shared_block(note_id):
        try:
            server().share_block(note_id)
        except GenerateError as e:
            return fail(e)
        return jsonify({"ok": True})

    @app.route("/api/shared/<note_id>/report", methods=["POST"])
    def shared_report(note_id):
        data = request.get_json() or {}
        try:
            server().share_report(note_id, data.get("reason", ""), data.get("details", ""))
        except GenerateError as e:
            return fail(e)
        return jsonify({"ok": True})
