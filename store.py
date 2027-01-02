"""
store.py — local persistence for Quick Notes.

Everything lives under Documents/Octis/ as JSON. Files are written
atomically (temp file + rename) so a crash or power loss mid-write
can never leave a half-written file behind.

Files
-----
classes.json        the student's classes (name, colour, meeting pattern)
card_progress.json  per-card mastery state, keyed by lecture folder
cram_cache.json     generated cram question pools, keyed by class
review.json         missed questions and their spaced-review schedule, by lecture folder

lecture_history.json is owned by app.py and only extended here.
"""

import json
import os
import shutil
import tempfile
import threading
import uuid
from datetime import datetime, date, timedelta

DATA_DIR = os.path.join(os.path.expanduser("~"), "Documents", "Octis")
os.makedirs(DATA_DIR, exist_ok=True)

CLASSES_FILE  = os.path.join(DATA_DIR, "classes.json")
PROGRESS_FILE = os.path.join(DATA_DIR, "card_progress.json")
CRAM_FILE     = os.path.join(DATA_DIR, "cram_cache.json")
REVIEW_FILE   = os.path.join(DATA_DIR, "review.json")

# Assigned in order as classes are created. Chosen to stay distinguishable
# under the common colour-vision deficiencies.
CLASS_COLORS = [
    "#4C72D9",  # blue
    "#D9822B",  # orange
    "#2E9E7C",  # green
    "#9B5DE5",  # purple
    "#C1476B",  # rose
    "#5BA3C7",  # cyan
]


# ── low-level helpers ──────────────────────────────────────────

def _load(path, default):
    if not os.path.exists(path):
        return default
    try:
        with open(path, "r", encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        # Corrupt or unreadable — fall back rather than crashing the app.
        return default


def _save(path, data):
    """
    Atomic write: build the new file beside the real one, then rename.
    os.replace is atomic on Windows and POSIX, so readers never see a
    partially written file.
    """
    directory = os.path.dirname(path)
    fd, tmp = tempfile.mkstemp(dir=directory, suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(data, f, indent=2)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, path)
    except Exception:
        try:
            os.unlink(tmp)
        except Exception:
            pass
        raise


# ── classes ────────────────────────────────────────────────────

def load_classes(email=""):
    """All classes belonging to one account."""
    everything = _load(CLASSES_FILE, [])
    email = (email or "").strip().lower()
    if not email:
        return []
    return [c for c in everything if (c.get("email") or "").lower() == email]


def create_class(email, name, days=None, times=None):
    """
    Add a class. Colour is auto-assigned from the palette, reusing the
    first colour not already taken by this account.
    """
    everything = _load(CLASSES_FILE, [])
    mine       = load_classes(email)

    used   = {c.get("color") for c in mine}
    colour = next((c for c in CLASS_COLORS if c not in used), CLASS_COLORS[0])

    entry = {
        "id":         uuid.uuid4().hex[:12],
        "email":      (email or "").strip().lower(),
        "name":       name.strip(),
        "color":      colour,
        # Meeting pattern. The student may type these in, but recordings
        # are the source of truth once a pattern emerges.
        "days":       days  or [],
        "times":      times or [],
        "created_at": datetime.now().isoformat(timespec="seconds"),
    }
    everything.append(entry)
    _save(CLASSES_FILE, everything)
    return entry


def update_class(email, class_id, **fields):
    """Rename, recolour, or adjust the meeting pattern of one class."""
    everything = _load(CLASSES_FILE, [])
    email = (email or "").strip().lower()
    for c in everything:
        if c.get("id") == class_id and (c.get("email") or "").lower() == email:
            for k, v in fields.items():
                if k in {"name", "color", "days", "times"} and v is not None:
                    c[k] = v
            _save(CLASSES_FILE, everything)
            return c
    return None


def delete_class(email, class_id):
    """
    Remove a class. Lectures are NOT deleted — app.py clears their
    class_id so they become unassigned rather than disappearing.
    """
    everything = _load(CLASSES_FILE, [])
    email = (email or "").strip().lower()
    kept = [c for c in everything
            if not (c.get("id") == class_id and (c.get("email") or "").lower() == email)]
    if len(kept) != len(everything):
        _save(CLASSES_FILE, kept)
        return True
    return False


def merge_classes(email, keep_id, absorb_id):
    """
    Fold one class into another. Returns True if the absorbed class was
    removed; the caller is responsible for repointing its lectures.
    """
    if keep_id == absorb_id:
        return False
    mine = {c["id"] for c in load_classes(email)}
    if keep_id not in mine or absorb_id not in mine:
        return False
    return delete_class(email, absorb_id)


# ── card progress ──────────────────────────────────────────────
#
# Keyed by lecture folder, then by a stable card key (the question
# text). Storing by question text rather than index means progress
# survives cards being added, removed, or reordered.

def load_progress(folder):
    return _load(PROGRESS_FILE, {}).get(folder, {})


def record_answer(folder, card_key, correct, confident):
    """
    Update one card's mastery after an answer.

    A card counts as mastered only after two successful AND confident
    recalls — one correct answer is the minimum, not the target, and
    fast-but-unsure clicks shouldn't retire a card.
    """
    everything = _load(PROGRESS_FILE, {})
    lecture    = everything.setdefault(folder, {})
    card       = lecture.setdefault(card_key, {"successes": 0, "attempts": 0})

    card["attempts"] = card.get("attempts", 0) + 1
    if correct and confident:
        card["successes"] = card.get("successes", 0) + 1
    elif not correct:
        card["successes"] = 0          # a miss resets the streak

    card["mastered"] = card["successes"] >= 2
    card["last_seen"] = datetime.now().isoformat(timespec="seconds")

    _save(PROGRESS_FILE, everything)
    return card


def reset_progress(folder):
    everything = _load(PROGRESS_FILE, {})
    if folder in everything:
        del everything[folder]
        _save(PROGRESS_FILE, everything)


# ── cram cache ─────────────────────────────────────────────────

def load_cram(class_id):
    """
    Returns {"questions": [...], "lectures": [folder, ...]} or None.
    'lectures' records which lectures the pool was built from, so new
    recordings can be topped up without regenerating everything.
    """
    return _load(CRAM_FILE, {}).get(class_id)


def save_cram(class_id, questions, lecture_folders):
    everything = _load(CRAM_FILE, {})
    everything[class_id] = {
        "questions":  questions,
        "lectures":   lecture_folders,
        "updated_at": datetime.now().isoformat(timespec="seconds"),
    }
    _save(CRAM_FILE, everything)


def merge_cram(class_id, new_questions, new_folders):
    """Add questions for newly recorded lectures without a full rebuild."""
    existing = load_cram(class_id)
    if not existing:
        save_cram(class_id, new_questions, new_folders)
        return

    questions = existing.get("questions", []) + new_questions
    folders   = list(dict.fromkeys(existing.get("lectures", []) + new_folders))
    save_cram(class_id, questions, folders)


# ── spaced review of missed questions ─────────────────────────
#
# Every question a student gets wrong (test, flashcards, Weak Spots)
# goes on the lecture's review list, keyed by the ORIGINAL question text.
#
#   stage 1  just missed        -> ask the SAME question again (lock it in)
#   stage 2  re-locked          -> tomorrow, a NEW question on the same idea
#   stage 3  one new version right -> 3 days later, another new version
#   mastered: new versions answered right on 2 different days
#
# Re-asking the exact question mostly tests recognition. A fresh version
# tests the idea itself, and spacing the reviews out is what makes it stick.

FIRST_GAP_DAYS  = 1
SECOND_GAP_DAYS = 3
WINS_TO_MASTER  = 2


def _today():
    return date.today()


def _day(d):
    return d.isoformat()


# One lock for review.json: answers can arrive a split second apart, and
# without it two saves could each miss the other's change.
_review_lock = threading.RLock()

MAX_TEXT     = 2000   # longest question/answer text kept
MAX_VERSIONS = 20     # how many past "new versions" we remember


def _load_review_all():
    """The whole review file as a dict. A broken file is kept as
    review.json.broken (so nothing is silently lost) and we start fresh."""
    if not os.path.exists(REVIEW_FILE):
        return {}
    try:
        with open(REVIEW_FILE, "r", encoding="utf-8") as f:
            data = json.load(f)
    except Exception:
        data = None
    if isinstance(data, dict):
        return {k: v for k, v in data.items() if isinstance(v, dict)}
    try:
        shutil.copyfile(REVIEW_FILE, REVIEW_FILE + ".broken")
    except Exception:
        pass
    return {}


def _clean_question(q):
    """Keep only the fields a question needs, with sane sizes."""
    if not isinstance(q, dict):
        return {}
    out = {}
    for k in ("type", "question", "model_answer", "answer", "explanation"):
        v = q.get(k)
        if isinstance(v, str):
            out[k] = v[:MAX_TEXT]
    if isinstance(q.get("choices"), list):
        out["choices"] = [str(c)[:MAX_TEXT] for c in q["choices"][:8]]
    if isinstance(q.get("correct_index"), int):
        out["correct_index"] = q["correct_index"]
    if isinstance(q.get("correct_answer"), bool):
        out["correct_answer"] = q["correct_answer"]
    return out


def load_review(folder):
    with _review_lock:
        return _load_review_all().get(folder, {})


def review_miss(folder, question, key=None):
    """question: the question dict that was answered wrong."""
    question = _clean_question(question)
    key = (key or question.get("question") or "").strip()[:MAX_TEXT]
    if not key:
        return None
    with _review_lock:
        return _review_miss(folder, question, key)


def _review_miss(folder, question, key):
    everything = _load_review_all()
    lecture    = everything.setdefault(folder, {})
    item = lecture.get(key) or {
        "key": key, "question": question, "misses": 0, "versions": [],
        "created": datetime.now().isoformat(timespec="seconds"),
    }
    item.update({
        "stage":    1,
        "retry":    question,        # the exact one they missed, asked again
        "variant":  None,
        "win_days": [],
        "next_due": _day(_today()),
        "mastered": False,
        "misses":   item.get("misses", 0) + 1,
        "last_seen": datetime.now().isoformat(timespec="seconds"),
    })
    lecture[key] = item
    _save(REVIEW_FILE, everything)
    return item


def review_right(folder, key, kind):
    """
    kind: "retry"   - the same question asked again in the review box
          "variant" - a new version of the idea
          "other"   - the original answered right elsewhere (test retake,
                      flashcards, Weak Spots)
    Does nothing for questions that are not on the review list.
    """
    with _review_lock:
        return _review_right(folder, key, kind)


def _review_right(folder, key, kind):
    everything = _load_review_all()
    lecture    = everything.get(folder, {})
    item       = lecture.get(str(key or "").strip()[:MAX_TEXT])
    if not item or item.get("mastered"):
        return item

    today = _today()
    stage = item.get("stage", 1)
    if stage == 1 and kind in ("retry", "other"):
        item["stage"]    = 2
        item["next_due"] = _day(today + timedelta(days=FIRST_GAP_DAYS))
        item["variant"]  = None
    elif stage >= 2 and kind == "variant":
        wins = item.setdefault("win_days", [])
        if _day(today) not in wins:
            wins.append(_day(today))
        item["variant"] = None          # next time, yet another new version
        if len(wins) >= WINS_TO_MASTER:
            item["mastered"] = True
            item["next_due"] = None
        else:
            item["stage"]    = 3
            item["next_due"] = _day(today + timedelta(days=SECOND_GAP_DAYS))
    item["last_seen"] = datetime.now().isoformat(timespec="seconds")
    _save(REVIEW_FILE, everything)
    return item


def review_set_variant(folder, key, question):
    question = _clean_question(question)
    with _review_lock:
        everything = _load_review_all()
        item       = everything.get(folder, {}).get(str(key or "").strip()[:MAX_TEXT])
        if not item:
            return None
        item["variant"] = question
        versions = item.setdefault("versions", [])
        versions.append(question.get("question", ""))
        del versions[:-MAX_VERSIONS]
        _save(REVIEW_FILE, everything)
        return item


def review_due_counts(folders):
    """{folder: number of review items due today or earlier} for these lectures."""
    with _review_lock:
        everything = _load_review_all()
    today = _day(_today())
    out = {}
    for f in folders:
        n = sum(1 for it in everything.get(f, {}).values()
                if isinstance(it, dict) and not it.get("mastered") and it.get("next_due") and it["next_due"] <= today)
        if n:
            out[f] = n
    return out
