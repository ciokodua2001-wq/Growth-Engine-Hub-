"""Read-only DEV check: project 122 plan vs owner plan. No emails or secrets."""
from pathlib import Path

url = None
for line in Path("/home/ubuntu/dev/app/.env").read_text().splitlines():
    if line.startswith("DATABASE_URL="):
        url = line.split("=", 1)[1].strip().strip('"').strip("'")
        break
if not url:
    raise SystemExit("no db")

import psycopg2

conn = psycopg2.connect(url)
cur = conn.cursor()
cur.execute("SELECT id, plan FROM projects WHERE id = 122")
print("project122", cur.fetchone())
cur.execute(
    """
    SELECT u.plan, u.subscription_status,
           (u.stripe_customer_id IS NOT NULL AND length(u.stripe_customer_id) > 0),
           COALESCE(u.is_owner, false)
    FROM projects p
    JOIN users u ON u.id = p.owner_id
    WHERE p.id = 122
    """
)
print("user122", cur.fetchone())
conn.close()
