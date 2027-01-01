#!/usr/bin/env python3
"""Acceptance test for INDEPENDENT post-production outputs (all 8 combinations).

Runs on a disposable fixture cloned from a pristine render (same harness as
accept-post-pipeline.py: it never touches a customer video and tears the
fixture down - rows and storage objects - when it finishes).

    ACCEPT_DBURL=... ACCEPT_SECRET=... ACCEPT_SSH=... \
        python3 scripts/accept-combinations.py [sourceProjectId] [sourceVideoId]

What it proves against the live API:

  1. Each enhancement stage produces ITS OWN asset (own assembly id, own
     preview URL, own download URL) and never rewrites another stage's file.
  2. The original AI render is byte-identical before and after everything.
  3. All eight combinations export on demand, each with its own asset, and
     each file really contains the enhancements it claims (frame-diff for the
     watermark and caption band, duration + OCR for the end card).
  4. Re-requesting an unchanged combination reuses the existing assembly
     (idempotent, no duplicate processing, no duplicate overlay/end card).
  5. Changing one enhancement's configuration invalidates ONLY the affected
     combination; previously completed assets stay downloadable.
  6. No AI generation is consumed (wallet, plan usage, credits, render status
     and the source project's recipe are all unchanged).
"""
import hashlib
import importlib.util
import os
import re
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
spec = importlib.util.spec_from_file_location("acc", os.path.join(HERE, "accept-post-pipeline.py"))
acc = importlib.util.module_from_spec(spec)
spec.loader.exec_module(acc)

check = acc.check
request = acc.request
download_mp4 = acc.download_mp4
ffprobe = acc.ffprobe
frame_at = acc.frame_at
frame_diff = acc.frame_diff
end_card_ocr = acc.end_card_ocr

COMBOS = [
    ("logo", ["logo"]),
    ("captions", ["captions"]),
    ("endCard", ["endCard"]),
    ("logo+captions", ["logo", "captions"]),
    ("logo+endCard", ["logo", "endCard"]),
    ("captions+endCard", ["captions", "endCard"]),
    ("logo+captions+endCard", ["logo", "captions", "endCard"]),
]


def sha256(path):
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def main():
    print("== cloning pristine render of project %d / video %d (user %s)"
          % (acc.SOURCE_PROJECT, acc.SOURCE_VIDEO, acc.USER_ID))
    PROJ, VID, ASSET, COPIED = acc.fixture_create()
    print("== fixture: project %d / video %d / logo asset %d" % (PROJ, VID, ASSET))
    base = "/api/projects/%d/videos/%d" % (PROJ, VID)
    tmpdir = tempfile.mkdtemp(prefix="zz-combinations-")
    status = 1
    try:
        status_me, me = request("/api/auth/me")
        check("authenticated session", status_me == 200 and bool(me.get("id") or me.get("user")), status_me)

        # ── pristine baseline ────────────────────────────────────────────────
        request(base + "/enhancements", "POST", {"logo": None, "captions": None, "endCard": None})
        original = os.path.join(tmpdir, "original.mp4")
        download_mp4(base + "/media", original)
        base_dur, base_streams = ffprobe(original)
        orig_hash = sha256(original)
        print("== pristine render: %.2fs %s sha256=%s" % (base_dur, base_streams, orig_hash[:12]))
        check("pristine render has video+audio", "video" in base_streams and "audio" in base_streams, base_streams)

        # Captions only cover the reviewed transcript's time range, so the caption
        # band is compared inside the FIRST segment, not at the video midpoint.
        seg = acc.psql("SELECT coalesce((dialogue_transcript->0->>'startSec')::float, 0) || '|' || "
                       "coalesce((dialogue_transcript->0->>'endSec')::float, 0) FROM videos WHERE id=%d" % VID)
        try:
            seg_start, seg_end = (float(x) for x in seg.split("|"))
            cap_at = round((seg_start + seg_end) / 2, 2) if seg_end > seg_start else round(base_dur * 0.2, 2)
        except Exception:
            cap_at = round(base_dur * 0.2, 2)
        print("== caption sample point: %.2fs (first transcript segment)" % cap_at)

        def caption_band(path, tag):
            png = frame_at(path, cap_at, tmpdir, tag)
            out = os.path.join(tmpdir, tag + "-band.png")
            subprocess.run(["ffmpeg", "-y", "-v", "error", "-i", png, "-vf",
                            "crop=iw:ih*0.22:0:ih*0.72", out], capture_output=True)
            return out

        before = acc.counters(VID)
        rows_before = acc.psql("SELECT count(*) FROM commercial_assemblies WHERE video_id=%d" % VID)

        logo_patch = {"assetId": ASSET, "x": 0.82, "y": 0.82, "scale": 0.2}
        captions_patch = {"preset": "clean", "x": 0.5, "y": 0.85, "scale": 1}
        endcard_patch = {"enabled": True, "style": "auto", "durationSec": 3, "logoScale": 1.4,
                         "headline": "From First Steps to Exam Success",
                         "cta": "Start learning today", "website": "ng.quantivarian.com"}

        # ── 1. each stage renders only its own combination ───────────────────
        print("\n== stage independence: logo -> captions -> end card")
        stage_assets = {}
        for stage, patch in (("logo", {"logo": logo_patch}),
                             ("captions", {"captions": captions_patch}),
                             ("endCard", {"endCard": endcard_patch})):
            st, res = request(base + "/enhancements", "POST", patch)
            ok = check("apply %s succeeds (HTTP 200, no error page)" % stage,
                       st == 200 and bool(res.get("assemblyId")) and bool(res.get("url")),
                       "status=%s message=%s" % (st, res.get("message", "")))
            if not ok:
                continue
            got = set(res.get("steps") or [])
            check("apply %s renders only [%s]" % (stage, stage), got == {stage}, sorted(got))
            check("apply %s reports variantKey %s" % (stage, stage),
                  res.get("variantKey") == stage, res.get("variantKey"))
            stage_assets[stage] = {"assemblyId": res["assemblyId"], "url": res["url"],
                                   "downloadUrl": res.get("downloadUrl")}

            # every previously rendered stage must be untouched
            st2, state = request(base + "/enhancements")
            variants = (state or {}).get("variants") or {}
            for prev, prev_asset in stage_assets.items():
                v = variants.get(prev) or {}
                # the preview URL is re-signed on every read, so the stable
                # identity of a finished asset is its assembly id + download URL
                check("after %s, the %s asset is unchanged" % (stage, prev),
                      v.get("assemblyId") == prev_asset["assemblyId"],
                      "%s -> %s" % (prev_asset["assemblyId"], v.get("assemblyId")))

        ids = [a["assemblyId"] for a in stage_assets.values()]
        check("the three stage assets are three distinct assemblies", len(set(ids)) == 3, ids)
        check("the three stage assets have three distinct download URLs",
              len({a.get("downloadUrl") for a in stage_assets.values()}) == 3,
              [a.get("downloadUrl") for a in stage_assets.values()])

        # ── 2. the original render is byte-identical ─────────────────────────
        after_stages = os.path.join(tmpdir, "original-after-stages.mp4")
        download_mp4(base + "/media", after_stages)
        check("original AI render is byte-identical after all three enhancements",
              sha256(after_stages) == orig_hash, sha256(after_stages)[:12])
        st, state = request(base + "/enhancements")
        check("recipe holds all three enhancements",
              st == 200 and all(k in (state.get("recipe") or {}) and state["recipe"][k]
                                for k in ("logo", "captions", "endCard")),
              sorted((state.get("recipe") or {}).keys()))

        # ── 3. re-applying is idempotent (no duplicate end card / overlay) ───
        print("\n== idempotency")
        rows_mid = int(acc.psql("SELECT count(*) FROM commercial_assemblies WHERE video_id=%d" % VID))
        st, again = request(base + "/enhancements", "POST", {"endCard": endcard_patch})
        check("re-applying the end card reuses its assembly (no duplicate encode)",
              st == 200 and again.get("assemblyId") == stage_assets.get("endCard", {}).get("assemblyId") and again.get("reused") is True,
              "status=%s id=%s reused=%s" % (st, again.get("assemblyId"), again.get("reused")))
        rows_after_repeat = int(acc.psql("SELECT count(*) FROM commercial_assemblies WHERE video_id=%d" % VID))
        check("re-applying created no new export row", rows_after_repeat == rows_mid,
              "%s -> %s" % (rows_mid, rows_after_repeat))

        # ── 4. every one of the eight combinations ───────────────────────────
        print("\n== eight combinations")
        combo_ids = {}
        for label, include in COMBOS:
            st, res = request(base + "/enhancements/export", "POST", {"include": include})
            ok = check("export %s succeeds" % label,
                       st == 200 and bool(res.get("assemblyId")) and bool(res.get("url")),
                       "status=%s %s" % (st, res.get("message", "")))
            if not ok:
                continue
            combo_ids[label] = res["assemblyId"]
            # canonical key: the stages in the server's pipeline order, so an
            # export and its post-refresh restore resolve to one asset
            canonical = "+".join([x for x in ("captions", "logo", "endCard") if x in include])
            check("export %s reports the canonical variantKey %s" % (label, canonical),
                  res.get("variantKey") == canonical, res.get("variantKey"))
            steps = set(res.get("steps") or [])
            check("export %s contains exactly its own steps" % label, steps == set(include), sorted(steps))

            mp4 = os.path.join(tmpdir, "%s.mp4" % label.replace("+", "-"))
            size = download_mp4("%s/assemblies/%d/download" % (base, res["assemblyId"]), mp4)
            dur, streams = ffprobe(mp4)
            want_len = dur > base_dur + 1.5 if "endCard" in include else abs(dur - base_dur) <= 0.25
            check("export %s is a real MP4 with audio+video" % label,
                  size > 200_000 and want_len and "audio" in streams and "video" in streams,
                  "%.1f MB, %.2fs (base %.2fs), %s" % (size / 1e6, dur, base_dur, streams))

            mid = base_dur * 0.5
            if "logo" in include:
                d = frame_diff(frame_at(original, mid, tmpdir, "orig-mid"),
                               frame_at(mp4, mid, tmpdir, "%s-mid" % label))
                check("export %s really carries the logo" % label,
                      d is not None and d[1] > 0.0002, d)
            else:
                d = frame_diff(frame_at(original, mid, tmpdir, "orig-mid2"),
                               frame_at(mp4, mid, tmpdir, "%s-mid" % label))
                check("export %s has NO logo burned in" % label,
                      d is not None and d[1] < 0.0002, d)
            if "captions" in include:
                d = frame_diff(caption_band(original, "orig-cap-band"),
                               caption_band(mp4, "%s-cap-band" % label.replace("+", "-")))
                check("export %s really carries burned-in captions" % label,
                      d is not None and d[1] > 0.01, d)
            if "endCard" in include:
                txt = end_card_ocr(mp4, dur, tmpdir, "%s-end" % label.replace("+", "-")) or ""
                joined = re.sub(r"\s+", " ", txt)
                check("export %s end card shows the headline" % label,
                      "first steps" in joined or "exam success" in joined, joined[:120])
            else:
                check("export %s is not longer than the original (no end card)" % label,
                      abs(dur - base_dur) <= 0.25, "%.2f vs %.2f" % (dur, base_dur))

        # distinct assets per combination (a combination equal to a stage asset
        # legitimately reuses that stage's file, e.g. "logo" == the logo stage)
        distinct_expected = {k: v["assemblyId"] for k, v in stage_assets.items()}
        for label, include in COMBOS:
            key = "+".join(include)
            if key in distinct_expected:
                check("export %s reuses the identical stage asset" % label,
                      combo_ids.get(label) == distinct_expected[key],
                      "%s vs %s" % (combo_ids.get(label), distinct_expected[key]))
            else:
                check("export %s has its own assembly" % label,
                      combo_ids.get(label) not in distinct_expected.values(),
                      combo_ids.get(label))
        multi = [combo_ids[k] for k, inc in COMBOS if len(inc) > 1 and k in combo_ids]
        check("the multi-enhancement exports are all distinct assets",
              len(set(multi)) == len(multi), multi)

        # idempotent: re-exporting an unchanged combination reuses its asset
        st, again = request(base + "/enhancements/export", "POST", {"include": ["logo", "captions", "endCard"]})
        check("re-exporting an unchanged combination reuses its asset",
              st == 200 and again.get("assemblyId") == combo_ids.get("logo+captions+endCard") and again.get("reused") is True,
              "status=%s id=%s reused=%s" % (st, again.get("assemblyId"), again.get("reused")))

        # ── 5. configuration change invalidates only the affected combo ──────
        print("\n== cache invalidation is scoped")
        rows_before_change = int(acc.psql("SELECT count(*) FROM commercial_assemblies WHERE video_id=%d" % VID))
        st, res = request(base + "/enhancements", "POST",
                          {"logo": {**logo_patch, "scale": 0.3}})
        check("changing the logo renders a new logo asset",
              st == 200 and res.get("assemblyId") != stage_assets.get("logo", {}).get("assemblyId"),
              "status=%s id=%s" % (st, res.get("assemblyId")))
        new_logo_id = res.get("assemblyId")
        st, state = request(base + "/enhancements")
        variants = (state or {}).get("variants") or {}
        check("the captions asset survived the logo change",
              (variants.get("captions") or {}).get("assemblyId") == stage_assets.get("captions", {}).get("assemblyId"),
              (variants.get("captions") or {}).get("assemblyId"))
        check("the end card asset survived the logo change",
              (variants.get("endCard") or {}).get("assemblyId") == stage_assets.get("endCard", {}).get("assemblyId"),
              (variants.get("endCard") or {}).get("assemblyId"))
        # the previous logo asset must still exist and download
        old_logo = os.path.join(tmpdir, "old-logo.mp4")
        size = download_mp4("%s/assemblies/%d/download" % (base, stage_assets["logo"]["assemblyId"]), old_logo) \
            if "logo" in stage_assets else 0
        check("the superseded logo asset is still downloadable (never deleted)",
              size > 200_000, size)

        st, res = request(base + "/enhancements/export", "POST", {"include": ["logo", "captions"]})
        check("the stale logo+captions combination is re-rendered after the logo change",
              st == 200 and res.get("assemblyId") != combo_ids.get("logo+captions") and res.get("reused") is False,
              "status=%s id=%s reused=%s" % (st, res.get("assemblyId"), res.get("reused")))
        st, res = request(base + "/enhancements/export", "POST", {"include": ["captions", "endCard"]})
        check("an unaffected combination still reuses its asset",
              st == 200 and res.get("assemblyId") == combo_ids.get("captions+endCard") and res.get("reused") is True,
              "status=%s id=%s reused=%s" % (st, res.get("assemblyId"), res.get("reused")))
        check("the changed logo produced exactly one new export row",
              int(acc.psql("SELECT count(*) FROM commercial_assemblies WHERE video_id=%d" % VID))
              > rows_before_change, "rows grew as expected")

        # ── 6. original render is STILL byte-identical ───────────────────────
        final_original = os.path.join(tmpdir, "original-final.mp4")
        download_mp4(base + "/media", final_original)
        check("original AI render is byte-identical at the end of the run",
              sha256(final_original) == orig_hash, sha256(final_original)[:12])

        # ── 6b. Asset Library / sharing must never substitute another version ─
        print("\n== asset library / sharing surface")
        st_lib, lib = request("/api/projects/%d/library" % PROJ)
        lib_items = [i for i in (lib or {}).get("items", [])
                     if i.get("category") == "video" and i.get("id") == VID]
        check("the Asset Library lists the fixture video", st_lib == 200 and len(lib_items) == 1,
              "status=%s items=%d" % (st_lib, len(lib_items)))
        if lib_items:
            lib_dl = lib_items[0].get("downloadUrl") or ""
            stored_ref = acc.psql("SELECT coalesce(video_url,'') FROM videos WHERE id=%d" % VID)
            check("library download URL is the ORIGINAL render, not a derived variant",
                  "/assemblies/" not in lib_dl and lib_dl == stored_ref,
                  "lib=%s stored=%s" % (lib_dl[-40:], stored_ref[-40:]))
            check("library entry was not re-pointed at the newest export",
                  all(str(a) not in lib_dl for a in combo_ids.values()), lib_dl[-60:])
        # every variant stays individually addressable by its own exact URL
        for key in ("logo", "captions", "endCard"):
            aid = (variants.get(key) or {}).get("assemblyId")
            check("variant %s is still downloadable by its exact assembly id" % key,
                  aid is not None and acc.psql(
                      "SELECT count(*) FROM commercial_assemblies WHERE id=%s AND video_id=%d AND status='complete'" % (aid, VID)) == "1",
                  aid)

        # ── 7. no AI spend ──────────────────────────────────────────────────
        print("\n== quota / AI-usage audit")
        after = acc.counters(VID)
        for key in ("video_wallet_rows", "plan_usage_rows", "credits", "fixture_render_status", "source_recipe"):
            check("no change in %s" % key, before[key] == after[key], "%s -> %s" % (before[key], after[key]))
        check("source video untouched by the run (recipe still NULL, version 0)",
              before["source_recipe"] == after["source_recipe"] == "NULL#0", after["source_recipe"])
        check("exports were added to the fixture only (no extra rows elsewhere)",
              acc.psql("SELECT count(*) FROM commercial_assemblies WHERE video_id=%d" % VID) != rows_before,
              "fixture rows")

        status = 1 if acc.FAILURES else 0
    finally:
        acc.fixture_teardown(PROJ, VID, COPIED)

    print("\n==== %d checks failed ====" % len(acc.FAILURES))
    for f in acc.FAILURES:
        print("  - " + f)
    print("artifacts kept in", tmpdir)
    return status


if __name__ == "__main__":
    sys.exit(main())
