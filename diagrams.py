"""
diagrams.py
===========
Label-the-diagram cards. A card is a picture (a slide or a picture in the
notes) with boxes covering its labels. The student names each covered part.

Saved per lecture in diagrams.json:
  [{id, src, title, boxes: [{id, x, y, w, h, label}], auto, made}]
  src:   "slides/002.png" or "images/<name>.png" inside the lecture folder
  boxes: where each cover goes, as fractions 0..1 of the picture

Where the covers come from (all free, all on the PC)
1. PowerPoint / PDF: the slide's own label text boxes (slides.py).
2. Windows' built-in text reader (OCR) for any other picture.
3. The student drags boxes by hand.

Routes
  GET  /api/slides?folder=                    the Slides tab
  GET  /api/lecture-file?folder=&path=        a slide or notes picture
  GET  /api/diagrams?folder=                  the cards
  POST /api/diagrams/save   {folder, diagram} add or change one card
  POST /api/diagrams/delete {folder, id}
  POST /api/diagrams/find-labels {folder, src}  OCR: suggested covers
"""

import json
import os
import re
import subprocess
import sys
import tempfile
import threading
import uuid
from datetime import datetime

from flask import jsonify, request, send_file

import slides

SRC_RE = re.compile(r"^(slides/\d{3}\.png|images/[a-f0-9]{32}\.(?:png|jpg|gif|webp))$")
MIME = {"png": "image/png", "jpg": "image/jpeg", "gif": "image/gif", "webp": "image/webp"}
MAX_CARDS = 500
MAX_BOXES = 60
MAX_LABEL = 80
PAD = 0.006                         # covers a little bigger than the words

_lock = threading.Lock()


# ── Store ─────────────────────────────────────────────────────

def _path(folder):
    return os.path.join(folder, "diagrams.json")


def load(folder):
    try:
        with open(_path(folder), encoding="utf-8") as f:
            data = json.load(f)
        return [d for d in data if isinstance(d, dict)] if isinstance(data, list) else []
    except Exception:
        return []


def _save(folder, cards):
    tmp = _path(folder) + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(cards, f, ensure_ascii=False)
    os.replace(tmp, _path(folder))


def _num(v, lo=0.0, hi=1.0):
    try:
        v = float(v)
    except (TypeError, ValueError):
        return None
    if v != v:                       # NaN
        return None
    return max(lo, min(hi, v))


def clean_boxes(boxes):
    """Only well-formed boxes inside the picture, with a short label."""
    out = []
    for b in boxes if isinstance(boxes, list) else []:
        if not isinstance(b, dict):
            continue
        x, y, w, h = (_num(b.get(k)) for k in ("x", "y", "w", "h"))
        if None in (x, y, w, h) or w < 0.004 or h < 0.004:
            continue
        w, h = min(w, 1 - x), min(h, 1 - y)
        label = " ".join(str(b.get("label") or "").split())[:MAX_LABEL]
        out.append({"id": str(b.get("id") or uuid.uuid4().hex[:8])[:16],
                    "x": round(x, 4), "y": round(y, 4), "w": round(w, 4), "h": round(h, 4),
                    "label": label})
        if len(out) >= MAX_BOXES:
            break
    return out


def boxes_from_labels(labels):
    """Slide labels (slides.py) -> covers, padded a little."""
    return clean_boxes([{
        "x": l["x"] - PAD, "y": l["y"] - PAD,
        "w": l["w"] + 2 * PAD, "h": l["h"] + 2 * PAD, "label": l["text"],
    } for l in labels])


def auto_from_slides(folder):
    """After an upload: one card for each slide that has 2+ labels on a diagram."""
    cards = []
    for s in slides.load(folder):
        labels = s.get("labels") or []
        if len(labels) >= 2 and s.get("image"):
            cards.append({
                "id": uuid.uuid4().hex[:12], "src": "slides/" + s["image"],
                "title": (s.get("title") or f"Slide {s['n']}")[:120],
                "slide": s["n"], "boxes": boxes_from_labels(labels),
                "auto": True, "made": datetime.now().isoformat(timespec="seconds"),
            })
    if cards:
        with _lock:
            _save(folder, load(folder) + cards)
    return len(cards)


# ── Windows OCR (built into Windows 10/11, no download) ───────

OCR_SCRIPT = r"""
$ErrorActionPreference = 'Stop'
$path = $args[0]
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$null = [Windows.Storage.StorageFile, Windows.Storage, ContentType = WindowsRuntime]
$null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType = WindowsRuntime]
$null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics, ContentType = WindowsRuntime]
$asTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and
  $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' })[0]
function Await($op, $type) {
  $t = $asTask.MakeGenericMethod($type).Invoke($null, @($op)); $t.Wait(-1) | Out-Null; $t.Result
}
$file = Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync($path)) ([Windows.Storage.StorageFile])
$stream = Await ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
$decoder = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
$bmp = Await ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
$engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
if ($null -eq $engine) { throw 'no OCR language installed' }
$result = Await ($engine.RecognizeAsync($bmp)) ([Windows.Media.Ocr.OcrResult])
$lines = @()
foreach ($line in $result.Lines) {
  $words = @()
  foreach ($w in $line.Words) {
    $r = $w.BoundingRect
    $words += @{ t = $w.Text; x = $r.X; y = $r.Y; w = $r.Width; h = $r.Height }
  }
  $lines += @{ words = $words }
}
$stream.Dispose()
@{ w = $bmp.PixelWidth; h = $bmp.PixelHeight; lines = $lines } | ConvertTo-Json -Depth 6 -Compress
"""


class OcrUnavailable(Exception):
    pass


def _ocr_ready(img):
    """
    The picture as Windows OCR reads it best: see-through parts on white,
    big pictures shrunk to 2400 px, and small ones (a diagram copied from a
    web page is often ~400 px wide, so its labels are ~8 px tall) enlarged
    2x. Tested on a real copied diagram: 1x found nothing usable, 2x found
    most labels, 3x got blurry and found less.
    """
    from PIL import Image
    if img.mode in ("RGBA", "LA", "P"):
        img = img.convert("RGBA")
        bg = Image.new("RGB", img.size, (255, 255, 255))
        bg.paste(img, mask=img.getchannel("A"))
        img = bg
    else:
        img = img.convert("RGB")
    big = max(img.size) or 1
    if big > 2400:
        scale = 2400 / big
    elif big < 1200:
        scale = 2.0
    else:
        scale = 1.0
    if scale != 1.0:
        img = img.resize((max(1, int(img.width * scale)), max(1, int(img.height * scale))),
                         Image.LANCZOS)
    return img


def _run_ocr(image_path):
    """Raw OCR result {w, h, lines:[{words:[{t,x,y,w,h}]}]} from Windows."""
    if sys.platform != "win32":
        raise OcrUnavailable("Finding labels automatically works in the Windows app. "
                             "You can still drag boxes over the labels yourself.")
    from PIL import Image
    tmp_dir = tempfile.mkdtemp(prefix="qn-ocr-")
    try:
        img = _ocr_ready(Image.open(image_path))
        png = os.path.join(tmp_dir, "ocr.png")
        img.save(png)
        ps1 = os.path.join(tmp_dir, "ocr.ps1")
        with open(ps1, "w", encoding="utf-8-sig") as f:
            f.write(OCR_SCRIPT)
        try:
            r = subprocess.run(
                ["powershell", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
                 "-File", ps1, png],
                capture_output=True, text=True, timeout=60, creationflags=0x08000000)
        except Exception as e:
            raise OcrUnavailable(f"Windows couldn't read the picture ({type(e).__name__}). "
                                 "Drag boxes over the labels instead.")
        if r.returncode != 0 or not r.stdout.strip():
            raise OcrUnavailable("Windows couldn't read the text in this picture. "
                                 "Drag boxes over the labels instead.")
        # Windows PowerShell leaves control characters (OCR sometimes "reads"
        # a bell or tab) unescaped in its JSON: read it leniently, so one odd
        # character can't wipe out every label
        try:
            return json.loads(r.stdout, strict=False)
        except ValueError:
            try:
                return json.loads(re.sub(r"[\x00-\x1f]", " ", r.stdout))
            except ValueError:
                raise OcrUnavailable("Windows couldn't read the text in this picture. "
                                     "Drag boxes over the labels instead.")
    finally:
        try:
            for n in os.listdir(tmp_dir):
                os.remove(os.path.join(tmp_dir, n))
            os.rmdir(tmp_dir)
        except OSError:
            pass


def _f(v):
    try:
        v = float(v)
        return v if v == v else 0.0
    except (TypeError, ValueError):
        return 0.0


_CTRL_RE = re.compile(r"[\x00-\x1f\x7f]")
MAX_OCR_BYTES = 15 * 1024 * 1024


def text_from_ocr(data):
    """OCR result -> plain text, one line per line Windows found."""
    if not isinstance(data, dict):
        return ""
    lines = data.get("lines") or []
    if isinstance(lines, dict):
        lines = [lines]
    if not isinstance(lines, list):
        return ""
    out = []
    for line in lines:
        if not isinstance(line, dict):
            continue
        words = line.get("words") or []
        if isinstance(words, dict):
            words = [words]
        if not isinstance(words, list):
            continue
        t = " ".join(_CTRL_RE.sub("", str(w.get("t", ""))).strip()
                     for w in words if isinstance(w, dict)).strip()
        if t:
            out.append(re.sub(r"\s+", " ", t))
    return "\n".join(out)[:200_000]


def labels_from_ocr(data):
    """
    OCR lines -> label covers. A line is split where words are far apart
    (labels on the left and right of a diagram can share a row). Long
    sentences, numbers and single letters are skipped.
    """
    if not isinstance(data, dict):
        return []
    W, H = _f(data.get("w")), _f(data.get("h"))
    if not W or not H:
        return []
    lines = data.get("lines") or []
    if isinstance(lines, dict):                 # ConvertTo-Json: one item is not a list
        lines = [lines]
    if not isinstance(lines, list):
        return []
    found = []
    for line in lines:
        if not isinstance(line, dict):
            continue
        words = line.get("words") or []
        if isinstance(words, dict):
            words = [words]
        if not isinstance(words, list):
            continue
        words = [{"t": _CTRL_RE.sub("", str(w.get("t", ""))), "x": _f(w.get("x")), "y": _f(w.get("y")),
                  "w": _f(w.get("w")), "h": _f(w.get("h"))}
                 for w in words if isinstance(w, dict) and _CTRL_RE.sub("", str(w.get("t", ""))).strip()]
        words.sort(key=lambda w: w.get("x", 0))
        groups, cur = [], []
        for w in words:
            if cur:
                prev = cur[-1]
                gap = w["x"] - (prev["x"] + prev["w"])
                if gap > 2.2 * max(prev["h"], w["h"], 1):
                    groups.append(cur)
                    cur = []
            cur.append(w)
        if cur:
            groups.append(cur)
        for g in groups:
            text = " ".join(str(w["t"]) for w in g)
            if text.rstrip().endswith((".", "!", "?")) and len(text.split()) >= 3:
                continue                         # a sentence, not a label
            label = slides._clean_label(text).rstrip(".,;:")
            if not slides._is_label(label) or len(label) < 2:
                continue
            x0 = min(w["x"] for w in g); y0 = min(w["y"] for w in g)
            x1 = max(w["x"] + w["w"] for w in g); y1 = max(w["y"] + w["h"] for w in g)
            found.append({"x": x0 / W - PAD, "y": y0 / H - PAD,
                          "w": (x1 - x0) / W + 2 * PAD, "h": (y1 - y0) / H + 2 * PAD,
                          "label": label})
    return clean_boxes(found)


# ── Routes ────────────────────────────────────────────────────

def register(app, my_folder):

    def body():
        data = request.get_json(silent=True)
        return data if isinstance(data, dict) else {}

    def file_path(folder, src):
        if not folder or not isinstance(src, str) or not SRC_RE.match(src):
            return ""
        p = os.path.join(folder, *src.split("/"))
        return p if os.path.isfile(p) else ""

    @app.route("/api/slides")
    def slides_list():
        folder = my_folder(request.args.get("folder"))
        if not folder:
            return jsonify({"error": "Lecture not found"}), 404
        data = slides.info(folder)
        return jsonify({"slides": data.get("slides", []), "drawn_by": data.get("drawn_by", ""),
                        "source": data.get("source", "")})

    @app.route("/api/lecture-file")
    def lecture_file():
        folder = my_folder(request.args.get("folder"))
        src = request.args.get("path", "")
        p = file_path(folder, src)
        if not p:
            return jsonify({"error": "Picture not found"}), 404
        resp = send_file(p, mimetype=MIME[src.rsplit(".", 1)[1]])
        resp.headers["Cache-Control"] = "private, max-age=86400"
        resp.headers["X-Content-Type-Options"] = "nosniff"
        return resp

    @app.route("/api/diagrams")
    def diagrams_list():
        folder = my_folder(request.args.get("folder"))
        if not folder:
            return jsonify({"error": "Lecture not found"}), 404
        # Cards whose picture was removed from the notes are left out
        cards = [c for c in load(folder) if file_path(folder, c.get("src"))]
        return jsonify({"diagrams": cards})

    @app.route("/api/diagrams/save", methods=["POST"])
    def diagrams_save():
        data = body()
        folder = my_folder(data.get("folder"))
        if not folder:
            return jsonify({"error": "Lecture not found"}), 404
        d = data.get("diagram")
        if not isinstance(d, dict) or not file_path(folder, d.get("src")):
            return jsonify({"error": "That picture isn't in this lecture."}), 400
        boxes = clean_boxes(d.get("boxes"))
        with _lock:
            cards = load(folder)
            cid = str(d.get("id") or "")[:16]
            old = next((c for c in cards if c.get("id") == cid), None) if cid else None
            if old is None and len(cards) >= MAX_CARDS:
                return jsonify({"error": f"A lecture can have up to {MAX_CARDS} diagram cards."}), 429
            card = old or {"id": uuid.uuid4().hex[:12],
                           "made": datetime.now().isoformat(timespec="seconds")}
            card.update({
                "src": d["src"], "boxes": boxes, "auto": False,
                "title": " ".join(str(d.get("title") or "").split())[:120] or "Diagram",
            })
            if isinstance(d.get("slide"), int):
                card["slide"] = d["slide"]
            if old is None:
                cards.append(card)
            try:
                _save(folder, cards)
            except OSError as e:
                return jsonify({"error": f"Could not save: {e.strerror or e}"}), 500
        return jsonify({"ok": True, "diagram": card})

    @app.route("/api/diagrams/delete", methods=["POST"])
    def diagrams_delete():
        data = body()
        folder = my_folder(data.get("folder"))
        if not folder:
            return jsonify({"error": "Lecture not found"}), 404
        cid = str(data.get("id") or "")
        with _lock:
            cards = load(folder)
            keep = [c for c in cards if c.get("id") != cid]
            if len(keep) == len(cards):
                return jsonify({"error": "Card not found"}), 404
            _save(folder, keep)
        return jsonify({"ok": True})

    @app.route("/api/slides/to-notes", methods=["POST"])
    def slide_to_notes():
        """Copy a slide picture into the notes' images folder, for the editor."""
        import shutil
        data = body()
        folder = my_folder(data.get("folder"))
        n = data.get("slide")
        if not folder or not isinstance(n, int) or isinstance(n, bool):
            return jsonify({"error": "Slide not found"}), 404
        p = file_path(folder, f"slides/{n:03d}.png") if 0 < n < 1000 else ""
        if not p:
            return jsonify({"error": "Slide not found"}), 404
        try:
            os.makedirs(os.path.join(folder, "images"), exist_ok=True)
            name = uuid.uuid4().hex + ".png"
            shutil.copyfile(p, os.path.join(folder, "images", name))
        except OSError as e:
            return jsonify({"error": f"Could not copy the slide: {e.strerror or e}"}), 500
        return jsonify({"ok": True, "name": name})

    @app.route("/api/diagrams/find-labels", methods=["POST"])
    def diagrams_find_labels():
        data = body()
        folder = my_folder(data.get("folder"))
        src = data.get("src")
        p = file_path(folder, src)
        if not p:
            return jsonify({"error": "Picture not found"}), 404
        # A slide from a PowerPoint/PDF already knows its labels
        m = re.match(r"^slides/(\d{3})\.png$", src)
        if m:
            s = next((x for x in slides.load(folder) if x.get("n") == int(m.group(1))), None)
            if s and s.get("labels"):
                return jsonify({"boxes": boxes_from_labels(s["labels"]), "from": "slide"})
        try:
            boxes = labels_from_ocr(_run_ocr(p))
        except OcrUnavailable as e:
            return jsonify({"error": str(e), "reason": "no_ocr"}), 422
        except Exception as e:
            return jsonify({"error": "Couldn't read the labels in this picture. "
                                     "Drag boxes over them instead.", "reason": "no_ocr"}), 422
        return jsonify({"boxes": boxes, "from": "ocr"})

    @app.route("/api/ocr-text", methods=["POST"])
    def ocr_text():
        """
        A picture pasted into the textbook box: Windows reads its words on
        this PC and only the text goes on (the picture is never sent).
        """
        f = request.files.get("file")
        if not f:
            return jsonify({"error": "No picture"}), 400
        data = f.read(MAX_OCR_BYTES + 1)
        if not data:
            return jsonify({"error": "The picture is empty."}), 400
        if len(data) > MAX_OCR_BYTES:
            return jsonify({"error": "That picture is too big (15 MB max)."}), 413
        tmp_dir = tempfile.mkdtemp(prefix="qn-ocrt-")
        try:
            path = os.path.join(tmp_dir, "in")
            with open(path, "wb") as out:
                out.write(data)
            try:
                from PIL import Image
                with Image.open(path) as im:
                    im.verify()
            except Exception:
                return jsonify({"error": "That file isn't a picture Quick Notes can read."}), 400
            try:
                text = text_from_ocr(_run_ocr(path))
            except OcrUnavailable as e:
                return jsonify({"error": str(e).replace("Drag boxes over the labels instead.", "")
                                .replace("You can still drag boxes over the labels yourself.", "")
                                .strip() or "Couldn't read this picture.", "reason": "no_ocr"}), 422
            except Exception:
                return jsonify({"error": "Couldn't read the words in this picture.", "reason": "no_ocr"}), 422
            if not text.strip():
                return jsonify({"error": "No words found in this picture. Try a sharper or bigger copy."}), 422
            return jsonify({"text": text})
        finally:
            try:
                for n in os.listdir(tmp_dir):
                    os.remove(os.path.join(tmp_dir, n))
                os.rmdir(tmp_dir)
            except OSError:
                pass
