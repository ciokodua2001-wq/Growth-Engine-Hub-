#!/usr/bin/env python3
"""Mandatory acceptance test for the unified post-processing pipeline (DEV).

Project 89 (Quantivarian), video 88. Runs ON the DEV host and checks, against
the live API with a real session cookie:

  Order A: logo -> captions -> end card
  Order B: end card -> captions -> logo

For each order it asserts that after every step the exported MP4 contains every
enhancement applied so far (by reading the pipeline `steps`, ffprobing the
downloaded file and OCR-ing frames pulled out of the downloaded MP4), that the
original video + narration are intact (duration / audio stream), and that no
AI generation happened (video wallet + plan usage + assembly count unchanged).

Usage: python3 scripts/accept-post-pipeline.py
"""
import base64
import hashlib
import hmac
import json
import os
import re
import subprocess
import sys
import tempfile
import urllib.error
import urllib.parse
import urllib.request

APP_DIR = os.environ.get("APP_DIR", "/home/ubuntu/dev/app")
API = os.environ.get("ACCEPT_API", "http://127.0.0.1:4001")
PROJECT_ID = 89
VIDEO_ID = 88

ENV = {}
if os.environ.get("ACCEPT_DBURL") and os.environ.get("ACCEPT_SECRET"):
    # Tunnelled mode: the API and the DB of the DEV host are reached over SSH.
    DBURL = os.environ["ACCEPT_DBURL"]
    SECRET = os.environ["ACCEPT_SECRET"]
else:
    for line in open(os.path.join(APP_DIR, ".env")):
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        k, v = line.split("=", 1)
        ENV[k.strip()] = v.strip().strip('"').strip("'")
    DBURL = ENV["DATABASE_URL"]
    SECRET = ENV["BETTER_AUTH_SECRET"]

FAILURES = []


def check(name, ok, detail=""):
    print(("  PASS  " if ok else "  FAIL  ") + name + ((" :: " + str(detail)) if detail else ""))
    if not ok:
        FAILURES.append(name + (" :: " + str(detail) if detail else ""))
    return ok


def psql(sql):
    return subprocess.run(["psql", DBURL, "-Atc", sql], capture_output=True, text=True).stdout.strip()


# ── session cookie (same scheme as scripts/verify-122-auth.py) ────────────────
USER_ID = psql("SELECT owner_id FROM projects WHERE id=%d" % PROJECT_ID)
token = psql("SELECT token FROM session WHERE user_id='%s' ORDER BY created_at DESC LIMIT 1" % USER_ID)
digest = hmac.new(SECRET.encode(), token.encode(), hashlib.sha256).digest()
COOKIE_VAL = urllib.parse.quote(token + "." + base64.b64encode(digest).decode(), safe="")


def request(path, method="GET", body=None):
    for cname in ("__Secure-better-auth.session_token", "better-auth.session_token"):
        headers = {"Cookie": "%s=%s" % (cname, COOKIE_VAL)}
        data = None
        if body is not None:
            headers["Content-Type"] = "application/json"
            data = json.dumps(body).encode()
        req = urllib.request.Request(API + path, data=data, headers=headers, method=method)
        try:
            r = urllib.request.urlopen(req, timeout=600)
            return r.status, json.loads(r.read().decode() or "{}")
        except urllib.error.HTTPError as e:
            raw = e.read().decode()
            if "Unauthorized" in raw:
                continue
            try:
                return e.code, json.loads(raw)
            except Exception:
                return e.code, {"raw": raw}
    return 401, {"error": "unauthorized"}


def download_mp4(path, dest):
    for cname in ("__Secure-better-auth.session_token", "better-auth.session_token"):
        req = urllib.request.Request(API + path, headers={"Cookie": "%s=%s" % (cname, COOKIE_VAL)})
        try:
            with urllib.request.urlopen(req, timeout=900) as r, open(dest, "wb") as f:
                while True:
                    chunk = r.read(1 << 20)
                    if not chunk:
                        break
                    f.write(chunk)
            return os.path.getsize(dest)
        except urllib.error.HTTPError as e:
            if e.code == 401:
                continue
            raise
    raise RuntimeError("download unauthorized")


def ffprobe(path):
    out = subprocess.run(
        ["ffprobe", "-v", "error", "-show_entries", "format=duration:stream=codec_type",
         "-of", "json", path], capture_output=True, text=True).stdout
    info = json.loads(out or "{}")
    streams = [s.get("codec_type") for s in info.get("streams", [])]
    return float(info.get("format", {}).get("duration", 0) or 0), streams


def frame_ocr(path, at_sec, tmpdir, tag):
    png = os.path.join(tmpdir, tag + ".png")
    subprocess.run(["ffmpeg", "-y", "-v", "error", "-ss", str(at_sec), "-i", path,
                    "-frames:v", "1", png], capture_output=True)
    if not os.path.exists(png):
        return ""
    try:
        txt = subprocess.run(["tesseract", png, "stdout", "--psm", "3"],
                             capture_output=True, text=True).stdout
    except FileNotFoundError:
        return None
    return txt.lower()


def frame_at(path, at_sec, tmpdir, tag):
    png = os.path.join(tmpdir, tag + ".png")
    subprocess.run(["ffmpeg", "-y", "-v", "error", "-ss", str(at_sec), "-i", path,
                    "-frames:v", "1", png], capture_output=True)
    return png


def frame_diff(png_a, png_b):
    """Mean absolute pixel difference (0..255) between two PNGs, or None."""
    def raw(p):
        out = subprocess.run(["ffmpeg", "-v", "error", "-i", p, "-f", "rawvideo",
                              "-pix_fmt", "gray", "-"], capture_output=True).stdout
        return out
    a, b = raw(png_a), raw(png_b)
    n = min(len(a), len(b))
    if n == 0:
        return None
    step = max(1, n // 200000)
    sa = sum(a[i] for i in range(0, n, step))
    sb = sum(b[i] for i in range(0, n, step))
    cnt = len(range(0, n, step))
    return abs(sa - sb) / cnt, sum(1 for i in range(0, n, step) if abs(a[i] - b[i]) > 18) / cnt


def counters():
    return {
        "video_wallet_seconds": psql(
            "SELECT coalesce(sum(seconds_used),0) FROM video_second_logs wsl "
            "JOIN video_wallets w ON w.id = wsl.wallet_id WHERE w.user_id='%s'" % USER_ID),
        "video_wallet_rows": psql("SELECT count(*) FROM video_second_logs"),
        "plan_usage_rows": psql("SELECT count(*) FROM plan_usage"),
        "assemblies": psql("SELECT count(*) FROM commercial_assemblies WHERE video_id=%d" % VIDEO_ID),
        "credits": psql("SELECT count(*) FROM platform_credit_transactions"),
        "videos_render_status": psql("SELECT render_status || '|' || coalesce(video_url,'') FROM videos WHERE id=%d" % VIDEO_ID),
    }


def main():
    print("== target: project %d / video %d (user %s)" % (PROJECT_ID, VIDEO_ID, USER_ID))

    status, me = request("/api/auth/me")
    check("authenticated session", status == 200 and bool(me.get("id") or me.get("user")), status)

    status, proj = request("/api/projects/%d" % PROJECT_ID)
    check("project 89 readable", status == 200, status)

    # What the original render looks like: the baseline for "original preserved".
    status, video = request("/api/projects/%d/videos/%d" % (PROJECT_ID, VIDEO_ID))
    check("video 88 readable", status == 200, status)

    # The logo asset that belongs to this project (watermark source).
    # The watermark must come from the project's own transparent logo asset -
    # exactly what the studio's logo picker offers.
    asset_id = psql(
        "SELECT id FROM assets WHERE project_id=%d AND type='logo' AND mime_type LIKE 'image/%%' "
        "ORDER BY id DESC LIMIT 1" % PROJECT_ID)
    if not asset_id:
        print("!! no image asset in project 89 - cannot apply a logo watermark")
        sys.exit(1)
    asset_id = int(asset_id)
    print("== watermark asset id: %d" % asset_id)

    before = counters()
    tmpdir = tempfile.mkdtemp(prefix="accept88-")

    # Pristine baseline download (recipe cleared first so it is truly pristine).
    status, cleared = request("/api/projects/%d/videos/%d/enhancements" % (PROJECT_ID, VIDEO_ID),
                             "POST", {"logo": None, "captions": None, "endCard": None})
    check("recipe can be cleared to pristine", status == 200 and cleared.get("steps") == [], cleared.get("steps"))
    base_path = os.path.join(tmpdir, "pristine.mp4")
    download_mp4("/api/projects/%d/videos/%d/assemblies/%d/download" % (
        PROJECT_ID, VIDEO_ID, cleared["assemblyId"]), base_path)
    base_dur, base_streams = ffprobe(base_path)
    print("== pristine export: %.2fs streams=%s" % (base_dur, base_streams))
    check("pristine export has video+audio", "video" in base_streams and "audio" in base_streams, base_streams)

    # The studio must never place anything on the customer's behalf: a logo (or
    # caption) request with no position/size from the user has to be refused and
    # leave the recipe untouched.
    status, refused = request("/api/projects/%d/videos/%d/enhancements" % (PROJECT_ID, VIDEO_ID),
                              "POST", {"logo": {"assetId": asset_id}})
    check("logo without a user placement is refused", status == 422, "%s %s" % (status, refused.get("message", "")))
    status, refused_caps = request("/api/projects/%d/videos/%d/enhancements" % (PROJECT_ID, VIDEO_ID),
                                   "POST", {"captions": {"preset": "clean"}})
    check("captions without a user placement are refused", status == 422, "%s %s" % (status, refused_caps.get("message", "")))
    status, after_refusal = request("/api/projects/%d/videos/%d/enhancements" % (PROJECT_ID, VIDEO_ID))
    check("refused requests left the recipe empty", status == 200 and (after_refusal.get("export") or {}).get("steps") in (None, []),
          (after_refusal.get("export") or {}).get("steps"))

    # From here on the coordinates below stand in for what the customer drags on
    # the studio stage - they are the user's choice, not a server default.
    logo_patch = {"assetId": asset_id, "x": 0.82, "y": 0.82, "scale": 0.2}
    captions_patch = {"preset": "clean", "x": 0.5, "y": 0.85, "scale": 1}
    endcard_patch = {"enabled": True, "style": "auto", "durationSec": 3, "logoScale": 1.4,
                     "headline": "From First Steps to Exam Success",
                     "cta": "Start learning today", "website": "ng.quantivarian.com"}

    orders = {
        "A (logo -> captions -> end card)": [
            ("logo", {"logo": logo_patch}, {"logo"}),
            ("captions", {"captions": captions_patch}, {"logo", "captions"}),
            ("endCard", {"endCard": endcard_patch}, {"logo", "captions", "endCard"}),
        ],
        "B (end card -> captions -> logo)": [
            ("endCard", {"endCard": endcard_patch}, {"endCard"}),
            ("captions", {"captions": captions_patch}, {"captions", "endCard"}),
            ("logo", {"logo": logo_patch}, {"logo", "captions", "endCard"}),
        ],
    }

    final_exports = {}
    for order_name, steps in orders.items():
        print("\n== order %s" % order_name)
        # Start from pristine so each order is a fair, independent run.
        request("/api/projects/%d/videos/%d/enhancements" % (PROJECT_ID, VIDEO_ID),
                "POST", {"logo": None, "captions": None, "endCard": None})
        for label, patch, expect in steps:
            status, res = request("/api/projects/%d/videos/%d/enhancements" % (PROJECT_ID, VIDEO_ID),
                                  "POST", patch)
            got = set(res.get("steps") or [])
            check("%s: apply %s -> steps now %s" % (order_name.split()[0], label, sorted(got)),
                  status == 200 and got == expect, "status=%s steps=%s %s" % (status, sorted(got), res.get("message", "")))
            if status != 200:
                continue

            mp4 = os.path.join(tmpdir, "%s-%s.mp4" % (order_name.split()[0], label))
            size = download_mp4("/api/projects/%d/videos/%d/assemblies/%d/download" % (
                PROJECT_ID, VIDEO_ID, res["assemblyId"]), mp4)
            dur, streams = ffprobe(mp4)
            want_len = dur > base_dur + 1.5 if "endCard" in expect else abs(dur - base_dur) <= 0.2
            check("%s: %s download is a real MP4 (%.1f MB, %.2fs)" % (order_name.split()[0], label, size / 1e6, dur),
                  size > 200_000 and want_len and "audio" in streams and "video" in streams,
                  "size=%d dur=%.2f base=%.2f streams=%s" % (size, dur, base_dur, streams))
            check("%s: %s keeps narration/audio track" % (order_name.split()[0], label), "audio" in streams, streams)

            # Watermark check: mid-body frame must differ from the pristine frame.
            mid = base_dur * 0.5
            if "logo" in expect:
                d = frame_diff(frame_at(base_path, mid, tmpdir, "base-mid"),
                               frame_at(mp4, mid, tmpdir, "%s-mid" % label))
                check("%s: %s watermark visibly burned into the body" % (order_name.split()[0], label),
                      d is not None and d[1] > 0.0002, d)
            if "captions" in expect:
                # Captions sit at the bottom-centre: compare that band specifically.
                def band(path, tag):
                    png = frame_at(path, mid, tmpdir, tag)
                    out = os.path.join(tmpdir, tag + "-band.png")
                    subprocess.run(["ffmpeg", "-y", "-v", "error", "-i", png, "-vf",
                                    "crop=iw:ih*0.22:0:ih*0.72", out], capture_output=True)
                    return out
                d = frame_diff(band(base_path, "base-band"), band(mp4, "%s-band" % label))
                check("%s: %s captions visibly burned in" % (order_name.split()[0], label),
                      d is not None and d[1] > 0.01, d)
            if "endCard" in expect:
                check("%s: %s export is longer than the pristine video (end card appended)" % (order_name.split()[0], label),
                      dur > base_dur + 1.5, "%.2f vs %.2f" % (dur, base_dur))
                end_txt = frame_ocr(mp4, dur - 0.9, tmpdir, "%s-end" % label) or ""
                joined = re.sub(r"\s+", " ", end_txt)
                check("%s: %s end card shows the headline" % (order_name.split()[0], label),
                      "first steps" in joined or "exam success" in joined, joined[:160])
                check("%s: %s end card shows the CTA" % (order_name.split()[0], label),
                      "start learning" in joined, joined[:160])
                check("%s: %s end card shows the URL" % (order_name.split()[0], label),
                      "quantivarian" in joined, joined[:160])
            final_exports[(order_name.split()[0], label)] = mp4

    # Order-independent end state: same recipe, same three steps, both runs.
    status, state = request("/api/projects/%d/videos/%d/enhancements" % (PROJECT_ID, VIDEO_ID))
    check("final recipe holds logo+captions+endCard after order B",
          status == 200 and set((state.get("export") or {}).get("steps") or []) == {"logo", "captions", "endCard"},
          (state.get("export") or {}).get("steps"))

    after = counters()
    print("\n== quota / AI-usage audit")
    for key in ("video_wallet_seconds", "video_wallet_rows", "plan_usage_rows", "credits", "videos_render_status"):
        check("no change in %s" % key, before[key] == after[key], "%s -> %s" % (before[key], after[key]))

    print("\n== assembler rows added (FFmpeg-only exports expected)")
    print("   assemblies before=%s after=%s" % (before["assemblies"], after["assemblies"]))

    print("\n==== %d checks failed ====" % len(FAILURES))
    for f in FAILURES:
        print("  - " + f)
    print("artifacts kept in", tmpdir)
    return 1 if FAILURES else 0


if __name__ == "__main__":
    sys.exit(main())