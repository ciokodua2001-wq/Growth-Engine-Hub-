#!/usr/bin/env python3
"""Restore a video to its pre-post-processing state (DEV/ops tool).

    python3 scripts/restore-video-enhancements.py <projectId> <videoId> [--dry-run]

What it removes - and ONLY this:
  * the post-processing recipe this pipeline wrote onto the video
    (videos.post_enhancements / post_enhancements_version, which are NULL / 0
    for any video that never went through the pipeline), and
  * export rows in commercial_assemblies whose options carry a `pipeline` block
    (i.e. files this pipeline composed), plus those files in object storage.

What it never touches: the video's own render (videos.video_url), its narration,
its assets, and every assembly the customer created by hand (postRenderLogo /
postRenderCaptions / postRenderEndCard rows).

Prints exactly what it will delete before doing anything; pass --dry-run to stop
after printing.
"""
import argparse
import json
import os
import subprocess
import sys

APP_DIR = os.environ.get("APP_DIR", "/home/ubuntu/dev/app")

env = {}
for line in open(os.path.join(APP_DIR, ".env")):
    line = line.strip()
    if line and not line.startswith("#") and "=" in line:
        k, v = line.split("=", 1)
        env[k.strip()] = v.strip().strip('"').strip("'")

DBURL = env["DATABASE_URL"]
BUCKET = env.get("DEFAULT_OBJECT_STORAGE_BUCKET_ID", "growthforge-media")

ap = argparse.ArgumentParser()
ap.add_argument("project_id", type=int)
ap.add_argument("video_id", type=int)
ap.add_argument("--dry-run", action="store_true")
args = ap.parse_args()
P, V = args.project_id, args.video_id


def psql(sql):
    r = subprocess.run(["psql", DBURL, "-Atc", sql], capture_output=True, text=True)
    if r.returncode != 0:
        raise SystemExit("psql failed: " + r.stderr.strip())
    return r.stdout.strip()


def s3(*cli_args):
    """aws s3 against the configured object store."""
    cmd = ["aws", "--endpoint-url", env["OBJECT_STORAGE_ENDPOINT"], "s3", *cli_args]
    e = dict(os.environ)
    e["AWS_ACCESS_KEY_ID"] = env["OBJECT_STORAGE_ACCESS_KEY_ID"]
    e["AWS_SECRET_ACCESS_KEY"] = env["OBJECT_STORAGE_SECRET_ACCESS_KEY"]
    e["AWS_DEFAULT_REGION"] = env.get("OBJECT_STORAGE_REGION", "ca-central-1")
    return subprocess.run(cmd, capture_output=True, text=True, env=e)


def key_from_ref(ref):
    """grok-object://bucket/key -> key"""
    if not ref or ref.startswith("http"):
        return None
    if ref.startswith("grok-object://"):
        rest = ref[len("grok-object://"):]
        return rest.split("/", 1)[1] if "/" in rest else None
    return ref


print("== before")
print("  video:", psql(
    "SELECT render_status || ' | ' || coalesce(video_url,'') || ' | version ' || coalesce(post_enhancements_version::text,'null') "
    "|| ' | recipe ' || coalesce(post_enhancements::text,'NULL') FROM videos WHERE id=%d AND project_id=%d" % (V, P))[:400])

test_rows = psql(
    "SELECT id || '|' || coalesce(video_url,'') FROM commercial_assemblies "
    "WHERE video_id=%d AND options::text LIKE '%%\"pipeline\"%%' ORDER BY id" % V)
rows = [r.split("|", 1) for r in test_rows.splitlines() if r]
print("  pipeline-generated exports:", [r[0] for r in rows] or "none")

keep = psql(
    "SELECT string_agg(id::text, ',' ORDER BY id) FROM commercial_assemblies "
    "WHERE video_id=%d AND options::text NOT LIKE '%%\"pipeline\"%%'" % V)
print("  customer's own assemblies kept:", keep or "none")

if args.dry_run:
    print("== dry run - nothing changed")
    sys.exit(0)

# 1. Delete the pipeline's composed files from storage.
for row_id, ref in rows:
    key = key_from_ref(ref)
    if not key:
        print("  (no deletable key for assembly %s: %s)" % (row_id, (ref or "")[:70]))
        continue
    res = s3("rm", "s3://%s/%s" % (BUCKET, key))
    print("  storage rm %s: %s" % (key, "ok" if res.returncode == 0 else res.stderr.strip()[:120]))

# 2. Delete the pipeline's export rows (customer assemblies untouched).
if rows:
    ids = ",".join(r[0] for r in rows)
    psql("DELETE FROM commercial_assemblies WHERE id IN (%s) AND options::text LIKE '%%\"pipeline\"%%'" % ids)

# 3. Clear the recipe the pipeline wrote - exactly the pre-pipeline NULL / 0.
psql("UPDATE videos SET post_enhancements = NULL, post_enhancements_version = 0 WHERE id=%d AND project_id=%d" % (V, P))

print("== after")
print("  video:", psql(
    "SELECT render_status || ' | ' || coalesce(video_url,'') || ' | version ' || coalesce(post_enhancements_version::text,'null') "
    "|| ' | recipe ' || coalesce(post_enhancements::text,'NULL') FROM videos WHERE id=%d AND project_id=%d" % (V, P))[:400])
print("  pipeline exports left:", psql(
    "SELECT count(*) FROM commercial_assemblies WHERE video_id=%d AND options::text LIKE '%%\"pipeline\"%%'" % V))
print("  assemblies for this video:", psql("SELECT count(*) FROM commercial_assemblies WHERE video_id=%d" % V))
print("  assets in project (unchanged):", psql("SELECT count(*) FROM assets WHERE project_id=%d" % P))