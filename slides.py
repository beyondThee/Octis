"""
slides.py
=========
The Slides tab: when a student uploads a PowerPoint (.pptx) or a PDF, keep
every slide as a picture, in order, with its text and speaker notes, so the
diagrams are not lost. Everything happens on the student's PC. Nothing here
is sent to the AI server (the text goes through the normal notes route).

What is saved in the lecture folder
- slides/001.png, 002.png ...   one picture per slide / page
- slides.json                   [{n, image, title, text, notes, labels}]
  labels: the short text pieces sitting on or next to a picture on that
  slide (e.g. "Left ventricle"), with where they are on the slide picture
  as fractions 0..1: {text, x, y, w, h}. These become the covers of
  label-the-diagram cards (see diagrams.py).

How slides become pictures
- PDF: every page is drawn with pdfium (pypdfium2). Labels come from the
  page's own text positions.
- PowerPoint: if Microsoft PowerPoint is on the PC, it exports each slide
  exactly as it looks (Windows only, run through PowerShell). If not, the
  app draws the slide itself from the file: pictures, text and simple
  shapes, in their places. Labels come from the text boxes' positions.
"""

import json
import os
import re
import subprocess
import sys
import tempfile

SLIDE_WIDTH_PX = 1600          # picture width for each slide
MAX_SLIDES     = 300
LABEL_MAX_WORDS = 6            # longer text is a sentence, not a label
LABEL_MAX_CHARS = 48


# ── Helpers ───────────────────────────────────────────────────

def _write_json(path, data):
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False)
    os.replace(tmp, path)


def load(folder):
    """The lecture's slides.json as a list, or [] when it has none."""
    path = os.path.join(folder or "", "slides.json")
    try:
        with open(path, encoding="utf-8") as f:
            data = json.load(f)
        return data.get("slides", []) if isinstance(data, dict) else []
    except Exception:
        return []


def mark_in_notes(folder):
    """Remember that this deck's pictures were put in the notes (done once)."""
    path = os.path.join(folder or "", "slides.json")
    try:
        with open(path, encoding="utf-8") as f:
            data = json.load(f)
        if not isinstance(data, dict) or data.get("in_notes"):
            return
        data["in_notes"] = True
        tmp = path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(data, f)
        os.replace(tmp, path)
    except Exception:
        pass


def info(folder):
    path = os.path.join(folder or "", "slides.json")
    try:
        with open(path, encoding="utf-8") as f:
            data = json.load(f)
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def _is_label(text):
    t = " ".join((text or "").split())
    if not t or len(t) > LABEL_MAX_CHARS or len(t.split()) > LABEL_MAX_WORDS:
        return False
    if not re.search(r"[A-Za-z]", t):
        return False                       # "1", "->", "3.2" are not labels
    return True


def _clean_label(text):
    t = " ".join((text or "").split())
    return re.sub(r"^[\-\u2022\u2013\u2014>*\s]+|[\s:\-\u2013\u2014>]+$", "", t)


def _near(a, b, gap):
    """Do two boxes (x, y, w, h) touch, allowing `gap` of space between them?"""
    return not (a[0] > b[0] + b[2] + gap or b[0] > a[0] + a[2] + gap or
                a[1] > b[1] + b[3] + gap or b[1] > a[1] + a[3] + gap)


def _labels_near_pictures(texts, pictures, gap=0.08, title=""):
    """Text boxes that are short and sit on or next to a picture.
    The slide's own title is never a label, even when it sits right above the picture."""
    out = []
    title_key = " ".join((title or "").split()).lower()
    for t, box in texts:
        label = _clean_label(t)
        if not _is_label(label):
            continue
        if title_key and " ".join(label.split()).lower() == title_key:
            continue
        if any(_near(box, p, gap) for p in pictures):
            out.append({"text": label, "x": round(box[0], 4), "y": round(box[1], 4),
                        "w": round(box[2], 4), "h": round(box[3], 4)})
    # Two pictures make the same label twice only by accident: keep one
    seen, uniq = set(), []
    for l in out:
        key = (l["text"].lower(), round(l["x"], 2), round(l["y"], 2))
        if key not in seen:
            seen.add(key)
            uniq.append(l)
    return uniq


# ── PDF ───────────────────────────────────────────────────────

def _pdf_slides(path, out_dir, progress):
    import pypdfium2 as pdfium
    import pypdfium2.raw as raw

    pdf = pdfium.PdfDocument(path)
    slides = []
    total = min(len(pdf), MAX_SLIDES)
    for i in range(total):
        progress(i + 1, total)
        page = pdf[i]
        pw, ph = page.get_size()
        scale = SLIDE_WIDTH_PX / pw if pw else 2
        img = page.render(scale=scale).to_pil()
        name = f"{i + 1:03d}.png"
        img.convert("RGB").save(os.path.join(out_dir, name), compress_level=4)

        tp = page.get_textpage()
        text = tp.get_text_range() or ""
        # Pieces of text with their boxes (PDF y counts up from the bottom)
        texts = []
        for r in range(tp.count_rects()):
            l, b, rgt, t = tp.get_rect(r)
            piece = tp.get_text_bounded(l, b, rgt, t) or ""
            if piece.strip():
                texts.append((piece, ((l) / pw, (ph - t) / ph, (rgt - l) / pw, (t - b) / ph)))
        pictures = []
        for obj in page.get_objects(filter=[raw.FPDF_PAGEOBJ_IMAGE], max_depth=3):
            l, b, rgt, t = obj.get_bounds()
            w, h = (rgt - l) / pw, (t - b) / ph
            if w * h > 0.02:               # ignore logos and tiny icons
                pictures.append((l / pw, (ph - t) / ph, w, h))
        lines = [" ".join(x.split()) for x in text.splitlines() if x.strip()]
        ptitle = lines[0][:120] if lines else ""
        slides.append({
            "n": i + 1, "image": name,
            "title": ptitle,
            "text": "\n".join(lines), "notes": "",
            "labels": _labels_near_pictures(texts, pictures, title=ptitle) if pictures else [],
        })
        tp.close()
        page.close()
    pdf.close()
    return slides, "full"


# ── PowerPoint ────────────────────────────────────────────────

EMU_PER_INCH = 914400


def _shape_boxes(shapes, sw, sh, xf=None):
    """
    Every shape on a slide with its box as fractions of the slide, going
    into groups. xf maps a group's inner coordinates to the slide.
    Yields (shape, (x, y, w, h)).
    """
    def apply(x, y, w, h):
        if xf:
            ox, oy, cx, cy, sx, sy = xf
            return ox + (x - cx) * sx, oy + (y - cy) * sy, w * sx, h * sy
        return x, y, w, h

    for shp in shapes:
        try:
            x, y, w, h = shp.left or 0, shp.top or 0, shp.width or 0, shp.height or 0
        except Exception:
            continue
        X, Y, W, H = apply(x, y, w, h)
        if getattr(shp, "shape_type", None) == 6:            # group
            try:
                xfrm = shp._element.grpSpPr.find(
                    "{http://schemas.openxmlformats.org/drawingml/2006/main}xfrm")
                ch_off = xfrm.find("{http://schemas.openxmlformats.org/drawingml/2006/main}chOff")
                ch_ext = xfrm.find("{http://schemas.openxmlformats.org/drawingml/2006/main}chExt")
                cx, cy = int(ch_off.get("x")), int(ch_off.get("y"))
                cw, chh = int(ch_ext.get("cx")) or 1, int(ch_ext.get("cy")) or 1
                inner = (X, Y, cx, cy, W / cw, H / chh)
            except Exception:
                inner = (X, Y, 0, 0, 1, 1)
            yield from _shape_boxes(shp.shapes, sw, sh, inner)
            continue
        yield shp, (X / sw, Y / sh, W / sw, H / sh)


def _text_extent(shp, text, box, sw, sh):
    """
    A text box is often much wider than its words. For a label cover we
    want just the words: guess their size from the font size (default 18 pt)
    and where the text sits in the box (left, centered or right).
    """
    from pptx.enum.text import PP_ALIGN
    try:
        pt, align = None, None
        for para in shp.text_frame.paragraphs:
            align = align or para.alignment
            for run in para.runs:
                if run.font.size:
                    pt = max(pt or 0, run.font.size.pt)
        pt = pt or 18
        lines = [l for l in text.split("\n") if l.strip()] or [text]
        tw = max(len(l) for l in lines) * pt * 0.5 * 12700 + 2 * 91440    # + margins
        th = len(lines) * pt * 1.25 * 12700 + 2 * 45720
        x, y, w, h = box
        # Long text wraps onto more lines. The width guess runs a little
        # high, so only count a wrap when it is clearly too wide.
        if w > 0 and tw / sw > w * 1.15:
            th *= -(-(tw / sw) // w)
        # Height: the text's own height (it can spill below a short box)
        W, H = min(w, tw / sw), min(th / sh, max(h, 1 - y))
        if align == PP_ALIGN.CENTER:
            x = x + (w - W) / 2
        elif align == PP_ALIGN.RIGHT:
            x = x + w - W
        return (x, y, W, H)
    except Exception:
        return box


def _pptx_read(path):
    """Text, notes, pictures and label boxes of every slide (no drawing)."""
    from pptx import Presentation
    from pptx.enum.shapes import MSO_SHAPE_TYPE, PP_PLACEHOLDER

    prs = Presentation(path)
    sw, sh = prs.slide_width or EMU_PER_INCH * 10, prs.slide_height or EMU_PER_INCH * 7.5
    slides = []
    for n, slide in enumerate(prs.slides, start=1):
        if n > MAX_SLIDES:
            break
        title, lines, texts, pictures, items = "", [], [], [], []
        for shp, box in _shape_boxes(slide.shapes, sw, sh):
            is_pic = getattr(shp, "shape_type", None) == MSO_SHAPE_TYPE.PICTURE \
                or (getattr(shp, "is_placeholder", False) and hasattr(shp, "image"))
            if is_pic:
                try:
                    blob, ext = shp.image.blob, shp.image.ext
                    if box[2] * box[3] > 0.02:
                        pictures.append(box)
                    items.append(("pic", box, (blob, ext)))
                except Exception:
                    pass
                continue
            if getattr(shp, "has_text_frame", False) and shp.text_frame.text.strip():
                t = shp.text_frame.text.strip()
                tight = _text_extent(shp, t, box, sw, sh)
                is_title = False
                try:
                    is_title = shp.is_placeholder and shp.placeholder_format.type in (
                        PP_PLACEHOLDER.TITLE, PP_PLACEHOLDER.CENTER_TITLE)
                except Exception:
                    pass
                if is_title and not title:
                    title = " ".join(t.split())
                lines.append(t)
                if not is_title:
                    texts.append((t, tight))
                items.append(("text", box, (shp, is_title)))
            elif getattr(shp, "has_table", False):
                for row in shp.table.rows:
                    cells = [c.text.strip() for c in row.cells]
                    if any(cells):
                        lines.append(" | ".join(cells))
                items.append(("table", box, shp))
            else:
                items.append(("shape", box, shp))
        notes = ""
        try:
            if slide.has_notes_slide and slide.notes_slide.notes_text_frame is not None:
                notes = slide.notes_slide.notes_text_frame.text.strip()
        except Exception:
            pass
        stitle = title or (" ".join(lines[0].split())[:120] if lines else "")
        slides.append({
            "n": n, "title": stitle,
            "text": "\n".join(lines), "notes": notes,
            "labels": _labels_near_pictures(texts, pictures, title=stitle) if pictures else [],
            "_items": items,
        })
    return slides, sw / sh


def _powerpoint_export(path, out_dir, count):
    """
    Ask Microsoft PowerPoint (if installed) to save every slide as a PNG.
    Windows only. Returns True when all slides came out.
    """
    if sys.platform != "win32" or os.environ.get("QN_NO_POWERPOINT"):
        return False
    script = r"""
$ErrorActionPreference = 'Stop'
$src = $args[0]; $dst = $args[1]; $w = [int]$args[2]
$app = New-Object -ComObject PowerPoint.Application
try {
  # ReadOnly, Untitled, WithWindow = false: nothing shows on screen
  $p = $app.Presentations.Open($src, -1, 0, 0)
  $h = [int]($w * $p.PageSetup.SlideHeight / $p.PageSetup.SlideWidth)
  $i = 1
  foreach ($s in $p.Slides) {
    $s.Export((Join-Path $dst ('{0:D3}.png' -f $i)), 'PNG', $w, $h)
    $i++
  }
  $p.Close()
} finally {
  if ($app.Presentations.Count -eq 0) { $app.Quit() }
}
"""
    fd, ps1 = tempfile.mkstemp(suffix=".ps1")
    with os.fdopen(fd, "w", encoding="utf-8-sig") as f:
        f.write(script)
    try:
        flags = 0x08000000 if sys.platform == "win32" else 0       # CREATE_NO_WINDOW
        subprocess.run(
            ["powershell", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
             "-File", ps1, os.path.abspath(path), os.path.abspath(out_dir), str(SLIDE_WIDTH_PX)],
            capture_output=True, timeout=60 + 5 * count, creationflags=flags)
    except Exception:
        return False
    finally:
        try:
            os.remove(ps1)
        except OSError:
            pass
    return all(os.path.exists(os.path.join(out_dir, f"{i:03d}.png")) for i in range(1, count + 1))


def _font(size, bold=False):
    from PIL import ImageFont
    names = (["segoeuib.ttf", "arialbd.ttf", "DejaVuSans-Bold.ttf"] if bold
             else ["segoeui.ttf", "arial.ttf", "DejaVuSans.ttf"])
    dirs = [os.path.join(os.environ.get("WINDIR", r"C:\Windows"), "Fonts"),
            "/usr/share/fonts/truetype/dejavu", "/Library/Fonts", "/System/Library/Fonts"]
    for d in dirs:
        for n in names:
            p = os.path.join(d, n)
            if os.path.exists(p):
                try:
                    return ImageFont.truetype(p, size)
                except Exception:
                    pass
    try:
        return ImageFont.load_default(size)
    except TypeError:
        return ImageFont.load_default()


def _wrap(draw, text, font, width):
    out = []
    for para in text.split("\n"):
        words, line = para.split(), ""
        for w in words:
            test = (line + " " + w).strip()
            if draw.textlength(test, font=font) <= width or not line:
                line = test
            else:
                out.append(line)
                line = w
        out.append(line)
    return out


_PIC_CACHE = {}          # the same logo / picture on many slides is drawn once


def _draw_slide(s, ratio, out_path):
    """Draw a slide from the file's own parts, for PCs without PowerPoint."""
    import io
    from PIL import Image, ImageDraw

    W = SLIDE_WIDTH_PX
    H = int(W / ratio)
    img = Image.new("RGB", (W, H), "white")
    d = ImageDraw.Draw(img)
    for kind, (x, y, w, h), data in s["_items"]:
        X, Y, BW, BH = int(x * W), int(y * H), max(1, int(w * W)), max(1, int(h * H))
        if kind == "pic":
            try:
                key = (hash(data[0]), BW, BH)
                pic = _PIC_CACHE.get(key)
                if pic is None:
                    pic = Image.open(io.BytesIO(data[0])).convert("RGBA").resize((BW, BH))
                    _PIC_CACHE.clear() if len(_PIC_CACHE) > 20 else None
                    _PIC_CACHE[key] = pic
                img.paste(pic, (X, Y), pic)
            except Exception:
                d.rectangle([X, Y, X + BW, Y + BH], outline="#bbbbbb", width=2)
        elif kind == "shape":
            shp = data
            try:
                if shp.shape_type == 9 or getattr(shp, "auto_shape_type", None) is None:
                    # a line / arrow: draw it corner to corner
                    if getattr(shp, "begin_x", None) is not None:
                        sx0, sy0 = shp.begin_x, shp.begin_y
                        sx1, sy1 = shp.end_x, shp.end_y
                        sw_, sh_ = s["_size"]
                        d.line([sx0 / sw_ * W, sy0 / sh_ * H, sx1 / sw_ * W, sy1 / sh_ * H],
                               fill="#333333", width=3)
                    continue
                color = None
                try:
                    if shp.fill.type == 1:
                        color = "#" + str(shp.fill.fore_color.rgb)
                except Exception:
                    color = None
                if color:
                    d.rounded_rectangle([X, Y, X + BW, Y + BH], radius=8, fill=color)
            except Exception:
                pass
        elif kind in ("text", "table"):
            if kind == "table":
                rows = [" | ".join(c.text.strip() for c in r.cells) for r in data.table.rows]
                text, is_title = "\n".join(rows), False
            else:
                shp, is_title = data
                text = shp.text_frame.text.strip()
            size = 54 if is_title else (30 if len(text) < 60 else 24)
            bold, align = is_title, None
            if kind == "text":
                # Use the slide's own font size, boldness and alignment when it has them
                try:
                    pt = None
                    for para in shp.text_frame.paragraphs:
                        align = align or para.alignment
                        for run in para.runs:
                            if run.font.size:
                                pt = max(pt or 0, run.font.size.pt)
                            if run.font.bold:
                                bold = True
                    if pt:
                        size = max(10, int(pt * 12700 / s["_size"][0] * W))
                except Exception:
                    pass
            font = _font(size, bold=bold)
            # A short label that PowerPoint fits on one line: shrink it to fit,
            # since our font runs wider than PowerPoint's (wrapping would move it
            # out from under its cover)
            if kind == "text" and "\n" not in text and len(text) <= 48:
                try:
                    while size > 10 and d.textlength(text, font=font) > BW - 12:
                        size = int(size * 0.92)
                        font = _font(size, bold=bold)
                except Exception:
                    pass
            lines = _wrap(d, text, font, max(BW - 12, 60))
            ty = Y + 4
            for line in lines:
                if ty > H - size:
                    break
                lx = X + 6
                try:
                    from pptx.enum.text import PP_ALIGN
                    lw = d.textlength(line, font=font)
                    if align == PP_ALIGN.RIGHT:
                        lx = X + BW - 6 - lw
                    elif align == PP_ALIGN.CENTER:
                        lx = X + (BW - lw) / 2
                except Exception:
                    pass
                d.text((lx, ty), line, fill="#1F1F2E", font=font)
                ty += int(size * 1.3)
    img.save(out_path, compress_level=4)


def _pptx_slides(path, out_dir, progress):
    from pptx import Presentation
    slides, ratio = _pptx_read(path)
    total = len(slides)
    progress(0, total)
    exported = total and _powerpoint_export(path, out_dir, total)
    if not exported:
        prs = Presentation(path)
        size = (prs.slide_width, prs.slide_height)
        for i, s in enumerate(slides, start=1):
            progress(i, total)
            s["_size"] = size
            try:
                _draw_slide(s, ratio, os.path.join(out_dir, f"{i:03d}.png"))
            except Exception:
                pass
    for i, s in enumerate(slides, start=1):
        name = f"{i:03d}.png"
        s["image"] = name if os.path.exists(os.path.join(out_dir, name)) else ""
        s.pop("_items", None)
        s.pop("_size", None)
    return slides, ("full" if exported else "drawn")


# ── Entry point ───────────────────────────────────────────────

def extract(path, filename, folder, progress=None):
    """
    Save the slides of an uploaded .pptx or .pdf into the lecture folder.
    Never raises: a lecture without a Slides tab is better than no lecture.
    Returns the number of slides saved.
    """
    progress = progress or (lambda done, total: None)
    ext = os.path.splitext(filename or path)[1].lower()
    if ext not in (".pptx", ".pdf"):
        return 0
    out_dir = os.path.join(folder, "slides")
    try:
        os.makedirs(out_dir, exist_ok=True)
        if ext == ".pdf":
            slides, how = _pdf_slides(path, out_dir, progress)
        else:
            slides, how = _pptx_slides(path, out_dir, progress)
    except Exception as e:
        print(f"[slides] could not read slides: {type(e).__name__}: {e}")
        return 0
    if not slides:
        return 0
    _write_json(os.path.join(folder, "slides.json"),
                {"source": ext[1:], "drawn_by": how, "filename": os.path.basename(filename or ""),
                 "slides": slides})
    return len(slides)
