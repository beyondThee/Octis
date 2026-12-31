"""
notes_edit.py
=============
Students can edit their own notes and add pictures (diagrams, slides,
photos of the board).

How it is stored
- notes.txt stays plain markdown text, as before.
- A picture is a line of its own:  ![picture](images/<random name>.png)
  The file sits in an "images" folder inside that lecture's folder, on the
  student's own PC. Pictures are never sent to the AI server.
- notes_ai.txt is the AI's last version of the notes. It is written the
  first time a student saves an edit, and again each time the AI rewrites
  the notes ("Enhance with Textbook"). Comparing the two tells us which
  lines the student wrote or changed, so a later AI rewrite can keep them.
- notes_before_textbook.txt / flashcards_before_textbook.txt: the notes and
  cards as they were just before the last "Enhance with Textbook", so the
  student can undo it.

Routes
- POST /api/notes/save          {folder, notes}      save edited notes
- POST /api/notes/image         form: folder, file   add a picture
- GET  /api/notes/image?folder=&name=                 show a picture
- POST /api/textbook/undo       {folder}             undo the last textbook add
"""

import os
import re
import uuid

from flask import jsonify, request, send_file

HEADER_NOTES = "LECTURE NOTES\n" + "=" * 40 + "\n\n"
HEADER_CARDS = "FLASHCARDS\n" + "=" * 40 + "\n\n"

MAX_NOTES_CHARS   = 500_000          # about 250 pages of notes
MAX_IMAGE_BYTES   = 15 * 1024 * 1024 # 15 MB a picture (the app shrinks big ones first)
MAX_IMAGES        = 300              # per lecture

# A picture line. Only our own images/ folder, only names we made.
IMAGE_NAME_RE = re.compile(r"^[a-f0-9]{32}\.(png|jpg|gif|webp)$")
IMAGE_LINE_RE = re.compile(r"^\s*!\[[^\]\n]*\]\(images/([a-f0-9]{32}\.(?:png|jpg|gif|webp))\)\s*$")
MIME = {"png": "image/png", "jpg": "image/jpeg", "gif": "image/gif", "webp": "image/webp"}


# ── Small helpers ─────────────────────────────────────────────

def read_body(folder, name):
    """A lecture file's text without the 2-line header output_saver writes."""
    path = os.path.join(folder or "", name)
    if not os.path.exists(path):
        return ""
    try:
        with open(path, "r", encoding="utf-8") as f:
            lines = f.read().split("\n")
    except Exception:
        return ""
    return "\n".join(lines[2:]).strip() if len(lines) > 2 else ""


def _write(path, text):
    """Write to a temp file first, then swap, so a crash never leaves half a file."""
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        f.write(text)
    os.replace(tmp, path)


def write_notes(folder, notes):
    _write(os.path.join(folder, "notes.txt"), HEADER_NOTES + notes)


def image_kind(data):
    """'png' / 'jpg' / 'gif' / 'webp' from the file's first bytes, or ''."""
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return "png"
    if data.startswith(b"\xff\xd8\xff"):
        return "jpg"
    if data[:6] in (b"GIF87a", b"GIF89a"):
        return "gif"
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "webp"
    return ""


def strip_images(text):
    """Notes without picture lines. Used for anything sent off the PC."""
    return "\n".join(l for l in (text or "").split("\n") if not IMAGE_LINE_RE.match(l))


def is_edited(folder):
    """True when the student changed the notes since the AI last wrote them."""
    base_path = os.path.join(folder or "", "notes_ai.txt")
    if not os.path.exists(base_path):
        return False
    return read_body(folder, "notes_ai.txt") != read_body(folder, "notes.txt")


# ── Keeping a student's lines through an AI rewrite ───────────

_HEAD_RE = re.compile(r"^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$")
_WORD_RE = re.compile(r"[a-z0-9][a-z0-9'-]{2,}")


def _key(line):
    return re.sub(r"\s+", " ", line.strip())


def _words(s):
    return set(_WORD_RE.findall(re.sub(r"\*\*|__|`", "", s.lower())))


def _heading(line):
    m = _HEAD_RE.match(line)
    return (len(m.group(1)), _key(m.group(2)).lower()) if m else None


def _still_there(line, new_lines, new_word_sets):
    """Is this student line (or something saying the same) in the new notes?"""
    k = _key(line)
    if any(_key(n) == k for n in new_lines):
        return True
    if IMAGE_LINE_RE.match(line):
        return False                    # pictures: only an exact match counts
    ws = _words(line)
    if len(ws) < 3:
        return False                    # too short to judge: put it back
    return any(len(ws & n) >= 0.8 * len(ws) for n in new_word_sets)


def keep_student_lines(new_notes, edited, base):
    """
    The AI just rewrote the notes (new_notes). Every line the student wrote
    or changed (lines in `edited` that are not in the AI's old version
    `base`), including pictures, must survive. Lines the AI kept or
    re-worded closely enough are left alone. The rest are put back where
    they were: in the same section (and the same sub-part, like "Know this
    cold", when the AI kept it), right after that part's own lines. Lines
    whose section is gone go in a "My own notes" section at the end.
    """
    base_keys = {_key(l) for l in base.split("\n") if l.strip()}
    new_lines = new_notes.split("\n")
    new_word_sets = [_words(l) for l in new_lines if l.strip()]
    levels = [h[0] for h in map(_heading, edited.split("\n")) if h]
    top = min(levels) if levels else 0
    if levels.count(1) == 1 and len(levels) > 1 and top == 1:
        top = min([l for l in levels if l > 1] or [1])   # a lone "# Title" is not a section

    # Student lines, with the section / sub-part they sat in
    missing = []                        # [(section, sub, line)]
    section = sub = None
    for line in edited.split("\n"):
        h = _heading(line)
        if not line.strip():
            continue
        student = _key(line) not in base_keys
        if student and not _still_there(line, new_lines, new_word_sets):
            missing.append((section if not (h and h[0] <= top) else None,
                            sub if not h else None, line))
        if h:
            if h[0] <= top:
                section, sub = h, None
            else:
                sub = h

    if not missing:
        return new_notes

    out = list(new_lines)

    def find(head, lo, hi):
        for i in range(lo, hi):
            h = _heading(out[i])
            if h and h[1] == head[1]:
                return i
        return None

    def own_end(i, stop_level):
        """End of heading i's own lines: the next heading (of any level,
        or only <= stop_level), then back over blank lines."""
        j = i + 1
        while j < len(out):
            hj = _heading(out[j])
            if hj and (stop_level is None or hj[0] <= stop_level):
                break
            j += 1
        while j > i + 1 and not out[j - 1].strip():
            j -= 1
        return j

    # Where each line goes (in the new notes as they are now), grouped so
    # lines that go to the same place stay in the order the student wrote
    leftovers = []
    groups = {}                         # position -> [lines]
    for sec, sub_h, line in missing:
        pos = None
        si = find(sec, 0, len(out)) if sec else None
        if si is not None:
            sec_end = own_end(si, sec[0])
            if sub_h:
                bi = find(sub_h, si + 1, sec_end)
                if bi is not None:
                    pos = own_end(bi, None)
            if pos is None:
                pos = own_end(si, None)
        if pos is None:
            leftovers.append(line)
        else:
            groups.setdefault(pos, []).append(line)

    # Insert from the bottom up so earlier positions stay right
    for pos in sorted(groups, reverse=True):
        block = []
        for line in groups[pos]:
            # A picture or heading needs blank lines around it to stand alone
            if IMAGE_LINE_RE.match(line) or _heading(line):
                block += ["", line, ""]
            else:
                block.append(line)
        out[pos:pos] = block

    text = "\n".join(out).rstrip()
    if leftovers:
        # A student section that the AI dropped already starts with its heading
        first = _heading(leftovers[0])
        head = "" if first and first[0] <= max(top, 1) else "## My own notes\n\n"
        text += "\n\n" + head + "\n".join(
            ("\n" + l + "\n") if (IMAGE_LINE_RE.match(l) or _heading(l)) else l for l in leftovers)
    return re.sub(r"\n{3,}", "\n\n", text).strip()


# ── Routes ────────────────────────────────────────────────────

def register(app, my_folder):
    """my_folder(folder) -> the folder if it is one of the signed-in user's lectures, else ''."""

    def body():
        data = request.get_json(silent=True)
        return data if isinstance(data, dict) else {}

    @app.route("/api/notes/save", methods=["POST"])
    def notes_save():
        data = body()
        folder = my_folder(data.get("folder"))
        if not folder:
            return jsonify({"error": "Lecture not found"}), 404
        notes = data.get("notes")
        if not isinstance(notes, str):
            return jsonify({"error": "No notes sent"}), 400
        notes = notes.replace("\r\n", "\n").replace("\x00", "").strip()
        if len(notes) > MAX_NOTES_CHARS:
            return jsonify({"error": "These notes are too long to save. Split them into two lectures."}), 413
        if not os.path.isdir(folder):
            return jsonify({"error": "This lecture's folder is missing"}), 404
        try:
            # First edit: keep the AI's version so a later rewrite can tell
            # the student's lines apart
            base_path = os.path.join(folder, "notes_ai.txt")
            if not os.path.exists(base_path):
                _write(base_path, HEADER_NOTES + read_body(folder, "notes.txt"))
            write_notes(folder, notes)
        except OSError as e:
            return jsonify({"error": f"Could not save your notes: {e.strerror or e}"}), 500
        return jsonify({"ok": True, "notes": notes})

    @app.route("/api/notes/image", methods=["POST"])
    def notes_image_add():
        folder = my_folder(request.form.get("folder"))
        if not folder or not os.path.isdir(folder):
            return jsonify({"error": "Lecture not found"}), 404
        f = request.files.get("file")
        if not f:
            return jsonify({"error": "No picture sent"}), 400
        data = f.read(MAX_IMAGE_BYTES + 1)
        if len(data) > MAX_IMAGE_BYTES:
            return jsonify({"error": "That picture is too big (over 15 MB)."}), 413
        kind = image_kind(data)
        if not kind:
            return jsonify({"error": "That file isn't a picture Quick Notes can show "
                                     "(PNG, JPG, GIF or WEBP)."}), 415
        img_dir = os.path.join(folder, "images")
        try:
            os.makedirs(img_dir, exist_ok=True)
            if len(os.listdir(img_dir)) >= MAX_IMAGES:
                return jsonify({"error": f"A lecture can have up to {MAX_IMAGES} pictures."}), 429
            name = uuid.uuid4().hex + "." + kind
            with open(os.path.join(img_dir, name), "wb") as out:
                out.write(data)
        except OSError as e:
            return jsonify({"error": f"Could not save the picture: {e.strerror or e}"}), 500
        return jsonify({"ok": True, "name": name, "line": f"![picture](images/{name})"})

    @app.route("/api/notes/image", methods=["GET"])
    def notes_image_get():
        folder = my_folder(request.args.get("folder"))
        name = request.args.get("name", "")
        if not folder or not IMAGE_NAME_RE.match(name):
            return jsonify({"error": "Picture not found"}), 404
        path = os.path.join(folder, "images", name)
        if not os.path.isfile(path):
            return jsonify({"error": "Picture not found"}), 404
        resp = send_file(path, mimetype=MIME[name.rsplit(".", 1)[1]])
        resp.headers["Cache-Control"] = "private, max-age=86400"
        resp.headers["X-Content-Type-Options"] = "nosniff"
        return resp

    @app.route("/api/textbook/undo", methods=["POST"])
    def textbook_undo():
        folder = my_folder(body().get("folder"))
        if not folder:
            return jsonify({"error": "Lecture not found"}), 404
        notes_bak = os.path.join(folder, "notes_before_textbook.txt")
        if not os.path.exists(notes_bak):
            return jsonify({"error": "There is nothing to undo."}), 404
        try:
            notes = read_body(folder, "notes_before_textbook.txt")
            cards = read_body(folder, "flashcards_before_textbook.txt")
            write_notes(folder, notes)
            if os.path.exists(os.path.join(folder, "flashcards_before_textbook.txt")):
                _write(os.path.join(folder, "flashcards.txt"), HEADER_CARDS + cards)
            # The AI version from before the textbook, so edit tracking stays right
            ai_bak = os.path.join(folder, "notes_ai_before_textbook.txt")
            if os.path.exists(ai_bak):
                os.replace(ai_bak, os.path.join(folder, "notes_ai.txt"))
            for n in ("notes_before_textbook.txt", "flashcards_before_textbook.txt"):
                try:
                    os.remove(os.path.join(folder, n))
                except OSError:
                    pass
        except OSError as e:
            return jsonify({"error": f"Could not undo: {e.strerror or e}"}), 500
        return jsonify({"ok": True, "notes": notes,
                        "flashcards": read_body(folder, "flashcards.txt")})


# ── Slide pictures in the notes (PowerPoint / PDF uploads) ────

_STOP = set("""about above after again also because been before being below between both
could does doing down during each from further have having here into itself just more most
other over same should some such than that their them then there these they this those through
under until very what when where which while with would your slide slides""".split())


def _topic_words(s):
    return {w for w in _words(s) if len(w) >= 4 and w not in _STOP}


def place_slide_pictures(notes, slide_list, names, alt_text=None, fallback="prev"):
    """
    Put one picture line per slide into the notes, each right under the
    heading of the section it is most about (shared words with the slide's
    title and text, rarer words count more). A slide that matches nothing
    goes with the slide before it, so the deck's order holds; slides before
    the first match go above the first section. names[i] is the picture
    file in images/ for slide_list[i].
    """
    import math
    lines = notes.split("\n")
    heads = [(i, h) for i, h in ((i, _heading(l)) for i, l in enumerate(lines)) if h]
    levels = [h[0] for _, h in heads]
    top = min(levels) if levels else 0
    if levels.count(1) == 1 and len(levels) > 1 and top == 1:
        top = min([l for l in levels if l > 1] or [1])   # a lone "# Title" is not a section
    starts = [i for i, h in heads if h[0] == top]
    # Words of each section: its heading counts twice
    secs = []
    for k, s in enumerate(starts):
        end = starts[k + 1] if k + 1 < len(starts) else len(lines)
        secs.append((s, _topic_words(lines[s]), _topic_words("\n".join(lines[s:end]))))
    df = {}
    for _, hw, bw in secs:
        for w in hw | bw:
            df[w] = df.get(w, 0) + 1
    idf = {w: math.log(1 + len(secs) / c) for w, c in df.items()}

    def alt(s):
        if alt_text:
            return alt_text
        t = re.sub(r"[\[\]\n\r]+", " ", s.get("title") or "").strip()[:80]
        return f"Slide {s.get('n')}" + (f": {t}" if t else "")

    place = {}                       # line index to insert after -> [picture lines]
    prev = None
    for s, name in zip(slide_list, names):
        if not name:
            continue
        tw = _topic_words(s.get("title") or "")
        bw = _topic_words((s.get("text") or "") + " " + (s.get("notes") or ""))
        best, best_score = None, 0.0
        for start, hwords, swords in secs:
            score = sum(idf.get(w, 0) for w in tw & swords) * 2 \
                + sum(idf.get(w, 0) for w in tw & hwords) * 2 \
                + sum(idf.get(w, 0) for w in bw & swords) * 0.5
            if score > best_score:
                best, best_score = start, score
        if best is None or best_score < 1.0:
            # no clear match: stay with the slide before (a deck), or go at the end
            best = prev if fallback == "prev" else "end"
        prev = best
        place.setdefault(best, []).append(f"![{alt(s)}](images/{name})")

    out = []
    tail = place.pop("end", [])
    lead = place.pop(None, [])
    lead = lead + tail if not secs else lead
    if not secs:                     # notes without sections: all at the end
        return (notes.rstrip() + "\n\n" + "\n\n".join(lead)).strip() if lead else notes
    for i, line in enumerate(lines):
        if i == starts[0] and lead:
            out += lead + [""]
        out.append(line)
        if i in place:
            out += [""] + place[i]
            # keep a blank line between the pictures and the section's text
            if i + 1 < len(lines) and lines[i + 1].strip():
                out.append("")
    if tail:
        while out and not out[-1].strip():
            out.pop()
        out += [""] + tail
    return "\n".join(out)


def place_picture(notes, name, words):
    """
    One pasted picture: under the section its words match best (words read
    on this PC, used only to choose the spot), else at the end of the notes.
    Returns (new notes, heading it went under or "").
    """
    line = f"![picture](images/{name})"
    new = place_slide_pictures(notes, [{"n": 0, "title": "", "text": words or ""}], [name],
                               alt_text="picture", fallback="end")
    heading = ""
    rows = new.split("\n")
    if line in rows and [r for r in rows if r.strip()][-1] != line:
        for l in reversed(rows[:rows.index(line)]):
            h = _HEAD_RE.match(l)
            if h:
                heading = _key(h.group(2))
                break
    return new, heading


def add_slides_to_notes(folder, slide_list, notes, fresh=True):
    """
    Copy each slide picture into images/ and place it in notes.txt. The AI's
    own version is kept in notes_ai.txt, so the pictures count as the
    student's lines and survive Enhance with Textbook. Returns the new notes.
    """
    import shutil
    os.makedirs(os.path.join(folder, "images"), exist_ok=True)
    names = []
    for s in slide_list[:MAX_IMAGES]:
        img = s.get("image") if isinstance(s, dict) else None
        src = os.path.join(folder, "slides", img) if isinstance(img, str) else ""
        if not img or not re.match(r"^\d{3}\.png$", img) or not os.path.isfile(src):
            names.append("")
            continue
        name = uuid.uuid4().hex + ".png"
        shutil.copyfile(src, os.path.join(folder, "images", name))
        names.append(name)
    new = place_slide_pictures(notes, slide_list[:MAX_IMAGES], names)
    # The AI's version, so the pictures count as the student's lines. A
    # student who already edited keeps their own base.
    if fresh or not os.path.exists(os.path.join(folder, "notes_ai.txt")):
        _write(os.path.join(folder, "notes_ai.txt"), HEADER_NOTES + notes)
    write_notes(folder, new)
    return new
