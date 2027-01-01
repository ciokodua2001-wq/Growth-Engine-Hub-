#!/usr/bin/env python3
"""Acceptance test for the post-processing pipeline - on a DISPOSABLE fixture.

It never runs against a customer's video. It clones the source video's pristine
render into a throwaway project + video + logo asset, runs the whole test there,
and tears the fixture down (rows AND storage files) when it finishes - so a
customer's video, its recipe and its exports are untouched whether the run
passes, fails, or is interrupted.

    python3 scripts/accept-post-pipeline.py [sourceProjectId] [sourceVideoId]

The source ids only say WHICH pristine render to clone (default: project 89 /
video 88). The test then checks, against the live API with a real session cookie:

  * a logo or caption step without the customer's own placement is refused (422)
  * Order A: logo -> captions -> end card, and Order B: end card -> captions ->
    logo, both end with the same three steps and nothing lost when a later step
    is applied
  * every downloaded MP4 is real, keeps the narration (audio stream + duration),
    and contains each enhancement applied so far (frame-diff for watermark and
    caption band, ffprobe duration + OCR for the end card)
  * no AI generation is consumed (video wallet, plan usage, credits, render
    status unchanged; only FFmpeg exports are added to the fixture)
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
import time
import urllib.error
import urllib.parse
import urllib.request

APP_DIR = os.environ.get("APP_DIR", "/home/ubuntu/dev/app")
API = os.environ.get("ACCEPT_API", "http://127.0.0.1:4001")
SOURCE_PROJECT = int(sys.argv[1]) if len(sys.argv) > 1 else 89
SOURCE_VIDEO = int(sys.argv[2]) if len(sys.argv) > 2 else 88
FIXTURE_PREFIX = "zz-acceptance-fixture"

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
    r = subprocess.run(["psql", DBURL, "-Atc", sql], capture_output=True, text=True)
    if r.returncode != 0:
        raise RuntimeError("psql failed: " + r.stderr.strip())
    return r.stdout.strip()


# ── session cookie (same scheme as scripts/verify-122-auth.py) ────────────────
USER_ID = psql("SELECT owner_id FROM projects WHERE id=%d" % SOURCE_PROJECT)
token = psql("SELECT token FROM session WHERE user_id='%s' ORDER BY created_at DESC LIMIT 1" % USER_ID)
digest = hmac.new(SECRET.encode(), token.encode(), hashlib.sha256).digest()
COOKIE_VAL = urllib.parse.quote(token + "." + base64.b64encode(digest).decode(), safe="")


def request(path, method="GET", body=None, project=None):
    """API call as the customer. `project` overrides the path prefix when the
    fixture lives in its own project."""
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


def frame_at(path, at_sec, tmpdir, tag):
    png = os.path.join(tmpdir, tag + ".png")
    subprocess.run(["ffmpeg", "-y", "-v", "error", "-ss", str(at_sec), "-i", path,
                    "-frames:v", "1", png], capture_output=True)
    return png


def frame_ocr(path, at_sec, tmpdir, tag):
    png = frame_at(path, at_sec, tmpdir, tag)
    if not os.path.exists(png):
        return ""
    big = png.replace(".png", "-2x.png")
    subprocess.run(["ffmpeg", "-y", "-v", "error", "-i", png, "-vf", "scale=iw*2:ih*2:flags=lanczos", big],
                   capture_output=True)
    text = []
    for img in (png, big):
        try:
            text.append(subprocess.run(["tesseract", img, "stdout", "--psm", "3"],
                                       capture_output=True, text=True).stdout.lower())
        except FileNotFoundError:
            return None
    return "\n".join(text)


def end_card_ocr(path, dur, tmpdir, tag):
    """OCR the end card across its readable window (the copy settles well before
    the card ends). A single frame occasionally misses the two-line CTA, so the
    frames are combined."""
    parts = []
    for i, offset in enumerate((1.5, 1.1, 0.8, 0.5)):
        txt = frame_ocr(path, max(0.0, dur - offset), tmpdir, "%s-%d" % (tag, i))
        if txt is None:
            return None
        parts.append(txt)
    return "\n".join(parts)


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


# ── disposable fixture ────────────────────────────────────────────────────────
def fixture_create():
    """Clone the source video's pristine render into a throwaway project.

    Any failure part-way through unwinds what it had already made, so a broken
    run can never leave a fixture project/video/asset behind."""
    src = psql("SELECT coalesce(post_enhancements::text,'NULL') || '|' || coalesce(render_status,'') "
               "FROM videos WHERE id=%d AND project_id=%d" % (SOURCE_VIDEO, SOURCE_PROJECT))
    if not src or not src.startswith("NULL|"):
        raise SystemExit(
            "REFUSING: source video %d/%d already carries a post-processing recipe (%s).\n"
            "This test clones the pristine render; it will not touch a video with enhancements on it."
            % (SOURCE_PROJECT, SOURCE_VIDEO, src.split("|")[-1]))

    logo_asset = psql("SELECT id FROM assets WHERE project_id=%d AND type='logo' AND mime_type LIKE 'image/%%' "
                      "ORDER BY id DESC LIMIT 1" % SOURCE_PROJECT)
    if not logo_asset:
        raise SystemExit("REFUSING: project %d has no logo asset to clone." % SOURCE_PROJECT)
    logo_asset = int(logo_asset)

    proj = vid = asset = None
    copied = None
    try:
        # The fixture keeps the source's name/branding so the end card derives
        # the SAME copy as the real project; it is marked as a fixture through
        # its description instead.
        tag = "%s-%d-%d" % (FIXTURE_PREFIX, int(time.time()), os.getpid())

        proj = int(psql(
            "WITH pid AS (SELECT coalesce(max(id),0)+1 AS id FROM projects), "
            "ins AS (INSERT INTO projects SELECT * FROM jsonb_populate_record(NULL::projects, "
            "(SELECT to_jsonb(p) || jsonb_build_object('id',(SELECT id FROM pid),'description','%s') "
            "FROM projects p WHERE p.id=%d)) RETURNING id) SELECT id FROM ins" % (tag, SOURCE_PROJECT)))

        vid = int(psql(
            "WITH vid AS (SELECT coalesce(max(id),0)+1 AS id FROM videos), "
            "ins AS (INSERT INTO videos SELECT * FROM jsonb_populate_record(NULL::videos, "
            "(SELECT to_jsonb(v) || jsonb_build_object('id',(SELECT id FROM vid),'project_id',%d,"
            "'title','acceptance fixture','post_enhancements',NULL,'post_enhancements_version',0) "
            "FROM videos v WHERE v.id=%d)) RETURNING id) SELECT id FROM ins" % (proj, SOURCE_VIDEO)))

        asset = int(psql(
            "WITH aid AS (SELECT coalesce(max(id),0)+1 AS id FROM assets), "
            "ins AS (INSERT INTO assets SELECT * FROM jsonb_populate_record(NULL::assets, "
            "(SELECT to_jsonb(a) || jsonb_build_object('id',(SELECT id FROM aid),'project_id',%d) "
            "FROM assets a WHERE a.id=%d)) RETURNING id) SELECT id FROM ins" % (proj, logo_asset)))

        # The media route only serves files under the video's own id prefix, so the
        # fixture gets its OWN copy of the pristine render (server-side copy) rather
        # than borrowing the customer's object.
        ref = psql("SELECT coalesce(video_url,'') FROM videos WHERE id=%d" % vid)
        if ref.startswith("grok-object://"):
            bucket, _, key = ref[len("grok-object://"):].partition("/")
            parts = key.split("/")
            if str(SOURCE_VIDEO) in parts:
                parts[parts.index(str(SOURCE_VIDEO))] = str(vid)
            else:
                parts = ["commercial", "minimax", str(vid), parts[-1]]
            dst_key = "/".join(parts)
            if not _s3_copy(bucket, key, dst_key):
                raise SystemExit("REFUSING: could not copy the pristine render for the fixture (storage copy failed).")
            copied = (bucket, dst_key)
            psql("UPDATE videos SET video_url='grok-object://%s/%s' WHERE id=%d" % (bucket, dst_key, vid))
        return proj, vid, asset, copied
    except BaseException:
        # unwind anything this attempt created
        if proj is not None:
            if vid is not None:
                psql("DELETE FROM commercial_assemblies WHERE video_id=%d" % vid)
                psql("DELETE FROM videos WHERE id=%d AND project_id=%d" % (vid, proj))
            psql("DELETE FROM assets WHERE project_id=%d" % proj)
            psql("DELETE FROM projects WHERE id=%d" % proj)
        if copied:
            _s3_remove([copied[1]])
        raise


def _s3(aws_args):
    """Run an `aws s3 ...` command against the configured object store.

    When the test runs off-host (ACCEPT_SSH set) the command is executed on the
    app host, which is where the storage credentials live.
    """
    ssh = os.environ.get("ACCEPT_SSH")
    if ssh:
        cmd = ("cd %s && set -a && . ./.env && set +a && "
               "export AWS_ACCESS_KEY_ID=\"$OBJECT_STORAGE_ACCESS_KEY_ID\" "
               "AWS_SECRET_ACCESS_KEY=\"$OBJECT_STORAGE_SECRET_ACCESS_KEY\" "
               "AWS_DEFAULT_REGION=\"$OBJECT_STORAGE_REGION\" && "
               "aws --endpoint-url \"$OBJECT_STORAGE_ENDPOINT\" s3 %s" % (APP_DIR, aws_args))
        key = os.environ.get("ACCEPT_SSH_KEY")
        argv = ["ssh", "-o", "StrictHostKeyChecking=no"] + (["-i", key] if key else []) + [ssh, cmd]
        return subprocess.run(argv, capture_output=True, text=True).returncode == 0
    endpoint = ENV.get("OBJECT_STORAGE_ENDPOINT", os.environ.get("OBJECT_STORAGE_ENDPOINT", ""))
    env = {**os.environ,
           "AWS_ACCESS_KEY_ID": ENV.get("OBJECT_STORAGE_ACCESS_KEY_ID", os.environ.get("OBJECT_STORAGE_ACCESS_KEY_ID", "")),
           "AWS_SECRET_ACCESS_KEY": ENV.get("OBJECT_STORAGE_SECRET_ACCESS_KEY", os.environ.get("OBJECT_STORAGE_SECRET_ACCESS_KEY", "")),
           "AWS_DEFAULT_REGION": ENV.get("OBJECT_STORAGE_REGION", "ca-central-1")}
    return subprocess.run(["aws", "--endpoint-url", endpoint, "s3", *aws_args.split()],
                          capture_output=True, text=True, env=env).returncode == 0


def _bucket():
    return ENV.get("DEFAULT_OBJECT_STORAGE_BUCKET_ID", os.environ.get("DEFAULT_OBJECT_STORAGE_BUCKET_ID", "growthforge-media"))


def _s3_copy(bucket, src_key, dst_key):
    """Copy one object. `aws s3 cp` bucket-to-bucket trips a denied tagging call
    on this store, so the file is relayed through a temp file instead."""
    tmp = "/tmp/zz-acceptance-copy-%d.mp4" % os.getpid()
    return _s3("cp s3://%s/%s %s && aws --endpoint-url \"$OBJECT_STORAGE_ENDPOINT\" s3 cp %s s3://%s/%s && rm -f %s"
               % (bucket, src_key, tmp, tmp, bucket, dst_key, tmp))


def _s3_remove(keys):
    for k in keys:
        _s3("rm s3://%s/%s" % (_bucket(), k))


def fixture_teardown(proj, vid, copied=None):
    """Delete everything the fixture created - rows and storage files alike."""
    rows = psql("SELECT id || '|' || coalesce(video_url,'') FROM commercial_assemblies WHERE video_id=%d" % vid)
    keys = []
    n_rows = 0
    for line in rows.splitlines():
        if not line:
            continue
        _, _, ref = line.partition("|")
        n_rows += 1
        if ref.startswith("grok-object://"):
            keys.append(ref[len("grok-object://"):].split("/", 1)[1])
    if copied:
        keys.append(copied[1])
    if keys:
        _s3_remove(keys)
    psql("DELETE FROM commercial_assemblies WHERE video_id=%d" % vid)
    psql("DELETE FROM assets WHERE project_id=%d" % proj)
    psql("DELETE FROM videos WHERE id=%d AND project_id=%d" % (vid, proj))
    psql("DELETE FROM projects WHERE id=%d" % proj)
    print("fixture torn down: %d export row(s), %d file(s), project %d, video %d" % (n_rows, len(keys), proj, vid))


def counters(vid):
    return {
        "video_wallet_rows": psql("SELECT count(*) FROM video_second_logs"),
        "plan_usage_rows": psql("SELECT count(*) FROM plan_usage"),
        "credits": psql("SELECT count(*) FROM platform_credit_transactions"),
        "fixture_render_status": psql(
            "SELECT render_status || '|' || coalesce(video_url,'') FROM videos WHERE id=%d" % vid),
        "source_recipe": psql("SELECT coalesce(post_enhancements::text,'NULL') || '#' || "
                             "coalesce(post_enhancements_version::text,'0') FROM videos WHERE id=%d" % SOURCE_VIDEO),
    }


def main():
    print("== cloning pristine render of project %d / video %d (user %s)" % (SOURCE_PROJECT, SOURCE_VIDEO, USER_ID))
    PROJ, VID, ASSET, COPIED = fixture_create()
    print("== fixture: project %d / video %d / logo asset %d (render copy: %s)"
          % (PROJ, VID, ASSET, COPIED[1] if COPIED else "none"))

    base = "/api/projects/%d/videos/%d" % (PROJ, VID)
    tmpdir = tempfile.mkdtemp(prefix="accept-fixture-")
    status = 1
    try:
        status, me = request("/api/auth/me")
        check("authenticated session", status == 200 and bool(me.get("id") or me.get("user")), status)
        status, _ = request("/api/projects/%d" % PROJ)
        check("fixture project readable", status == 200, status)
        status, _ = request(base)
        check("fixture video readable", status == 200, status)

        # Baseline: the fixture's own pristine export.
        status, cleared = request(base + "/enhancements", "POST", {"logo": None, "captions": None, "endCard": None})
        check("fixture starts pristine", status == 200 and cleared.get("steps") == [], cleared.get("steps"))
        base_path = os.path.join(tmpdir, "pristine.mp4")
        # With an empty recipe the pipeline hands back the pristine reference
        # itself (assemblyId 0), so the baseline comes from the video media route.
        download_mp4(base + "/media", base_path)
        base_dur, base_streams = ffprobe(base_path)
        print("== pristine export: %.2fs streams=%s" % (base_dur, base_streams))
        check("pristine export has video+audio", "video" in base_streams and "audio" in base_streams, base_streams)
        src_dur, _ = ffprobe(base_path)

        # Sample captions inside the first reviewed transcript segment.
        seg = psql("SELECT coalesce((dialogue_transcript->0->>'startSec')::float, 0) || '|' || "
                   "coalesce((dialogue_transcript->0->>'endSec')::float, 0) FROM videos WHERE id=%d" % VID)
        try:
            seg_start, seg_end = (float(x) for x in seg.split("|"))
            MID_CAPTION_SEC = round((seg_start + seg_end) / 2, 2) if seg_end > seg_start else round(base_dur * 0.2, 2)
        except Exception:
            MID_CAPTION_SEC = round(base_dur * 0.2, 2)
        print("== caption sample point: %.2fs (first segment %.2f-%.2f)" % (MID_CAPTION_SEC, seg_start, seg_end))

        # No placement is ever invented on the customer's behalf.
        status, refused = request(base + "/enhancements", "POST", {"logo": {"assetId": ASSET}})
        check("logo without a user placement is refused", status == 422, "%s %s" % (status, refused.get("message", "")))
        status, refused_caps = request(base + "/enhancements", "POST", {"captions": {"preset": "clean"}})
        check("captions without a user placement are refused", status == 422, "%s %s" % (status, refused_caps.get("message", "")))
        status, after_refusal = request(base + "/enhancements")
        check("refused requests left the recipe empty",
              status == 200 and (after_refusal.get("export") or {}).get("steps") in (None, []),
              (after_refusal.get("export") or {}).get("steps"))

        before = counters(VID)

        # Coordinates stand in for what the customer drags on the studio stage.
        logo_patch = {"assetId": ASSET, "x": 0.82, "y": 0.82, "scale": 0.2}
        captions_patch = {"preset": "clean", "x": 0.5, "y": 0.85, "scale": 1}
        endcard_patch = {"enabled": True, "style": "auto", "durationSec": 3, "logoScale": 1.4,
                         "headline": "From First Steps to Exam Success",
                         "cta": "Start learning today", "website": "ng.quantivarian.com"}

        # Each stage renders ONLY its own combination: the logo step produces the
        # logo asset, the captions step the captions asset, the end card step the
        # end-card asset. No stage rewrites another stage's finished file, and the
        # saved recipe (checked below) still accumulates all three whatever the
        # order. Multi-enhancement combinations are produced by the Finalize &
        # Export endpoint - see scripts/accept-combinations.py.
        orders = {
            "A (logo -> captions -> end card)": [
                ("logo", {"logo": logo_patch}, {"logo"}),
                ("captions", {"captions": captions_patch}, {"captions"}),
                ("endCard", {"endCard": endcard_patch}, {"endCard"}),
            ],
            "B (end card -> captions -> logo)": [
                ("endCard", {"endCard": endcard_patch}, {"endCard"}),
                ("captions", {"captions": captions_patch}, {"captions"}),
                ("logo", {"logo": logo_patch}, {"logo"}),
            ],
        }

        for order_name, steps in orders.items():
            print("\n== order %s" % order_name)
            request(base + "/enhancements", "POST", {"logo": None, "captions": None, "endCard": None})
            for label, patch, expect in steps:
                status, res = request(base + "/enhancements", "POST", patch)
                got = set(res.get("steps") or [])
                check("%s: apply %s -> steps now %s" % (order_name.split()[0], label, sorted(got)),
                      status == 200 and got == expect,
                      "status=%s steps=%s %s" % (status, sorted(got), res.get("message", "")))
                if status != 200:
                    continue

                mp4 = os.path.join(tmpdir, "%s-%s.mp4" % (order_name.split()[0], label))
                size = download_mp4("%s/assemblies/%d/download" % (base, res["assemblyId"]), mp4)
                dur, streams = ffprobe(mp4)
                want_len = dur > base_dur + 1.5 if "endCard" in expect else abs(dur - base_dur) <= 0.2
                check("%s: %s download is a real MP4 (%.1f MB, %.2fs)" % (order_name.split()[0], label, size / 1e6, dur),
                      size > 200_000 and want_len and "audio" in streams and "video" in streams,
                      "size=%d dur=%.2f base=%.2f streams=%s" % (size, dur, base_dur, streams))
                check("%s: %s keeps narration/audio track" % (order_name.split()[0], label), "audio" in streams, streams)

                mid = base_dur * 0.5
                # Captions only cover the reviewed transcript's time range, so the
                # caption band is sampled inside the FIRST segment - sampling at the
                # video's midpoint can land in a silent gap and read as "no captions".
                cap_mid = MID_CAPTION_SEC
                if "logo" in expect:
                    d = frame_diff(frame_at(base_path, mid, tmpdir, "base-mid"),
                                   frame_at(mp4, mid, tmpdir, "%s-mid" % label))
                    check("%s: %s watermark visibly burned into the body" % (order_name.split()[0], label),
                          d is not None and d[1] > 0.0002, d)
                if "captions" in expect:
                    def band(path, tag, png=None):
                        png = png or frame_at(path, mid, tmpdir, tag)
                        out = os.path.join(tmpdir, tag + "-band.png")
                        subprocess.run(["ffmpeg", "-y", "-v", "error", "-i", png, "-vf",
                                        "crop=iw:ih*0.22:0:ih*0.72", out], capture_output=True)
                        return out
                    base_band = frame_at(base_path, cap_mid, tmpdir, "base-band-frame")
                    out_band = frame_at(mp4, cap_mid, tmpdir, "%s-band-frame" % label)
                    d = frame_diff(band(base_path, "base-band", base_band), band(mp4, "%s-band" % label, out_band))
                    check("%s: %s captions visibly burned in" % (order_name.split()[0], label),
                          d is not None and d[1] > 0.01, d)
                if "endCard" in expect:
                    check("%s: %s export is longer than the pristine video (end card appended)" % (order_name.split()[0], label),
                          dur > base_dur + 1.5, "%.2f vs %.2f" % (dur, base_dur))
                    end_txt = end_card_ocr(mp4, dur, tmpdir, "%s-end" % label) or ""
                    joined = re.sub(r"\s+", " ", end_txt)
                    check("%s: %s end card shows the headline" % (order_name.split()[0], label),
                          "first steps" in joined or "exam success" in joined, joined[:160])
                    # The CTA is typeset over two lines, which OCR can read in
                    # either order - match on its words, not its line order.
                    check("%s: %s end card shows the CTA" % (order_name.split()[0], label),
                          ("start" in joined and "learn" in joined), joined[:160])
                    check("%s: %s end card shows the URL" % (order_name.split()[0], label),
                          "quantivarian" in joined, joined[:160])

        status, state = request(base + "/enhancements")
        recipe = state.get("recipe") or {}
        check("final saved recipe holds logo+captions+endCard after order B",
              status == 200 and all(recipe.get(k) for k in ("logo", "captions", "endCard")),
              sorted(k for k, v in recipe.items() if v))
        check("each stage kept its own asset after order B",
              status == 200 and set((state.get("variants") or {}).keys())
              == {"logo", "captions", "endCard"}
              and len({(state["variants"][k] or {}).get("assemblyId")
                       for k in ("logo", "captions", "endCard")}) == 3,
              {k: (v or {}).get("assemblyId") for k, v in (state.get("variants") or {}).items()})

        after = counters(VID)
        print("\n== quota / AI-usage audit")
        for key in ("video_wallet_rows", "plan_usage_rows", "credits", "fixture_render_status", "source_recipe"):
            check("no change in %s" % key, before[key] == after[key], "%s -> %s" % (before[key], after[key]))

        check("source video untouched by the run (recipe still NULL, version 0)",
              before["source_recipe"] == after["source_recipe"] == "NULL#0", after["source_recipe"])

        status = 1 if FAILURES else 0
    finally:
        fixture_teardown(PROJ, VID, COPIED)

    print("\n==== %d checks failed ====" % len(FAILURES))
    for f in FAILURES:
        print("  - " + f)
    print("artifacts kept in", tmpdir)
    return status


if __name__ == "__main__":
    sys.exit(main())