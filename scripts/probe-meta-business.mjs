// Probe which Graph fields expose the Business portfolio behind a Page, using
// the stored Page token. If one of these resolves, the Meta Business Suite
// composer can be opened with both asset_id and business_id (the combination
// Meta itself appends), instead of landing on Suite Home.
import crypto from "node:crypto";
import fs from "node:fs";
import { execFileSync } from "node:child_process";

const env = Object.fromEntries(
  fs.readFileSync("/home/ubuntu/dev/app/.env", "utf8")
    .split("\n")
    .filter((line) => /^[A-Z0-9_]+=/.test(line))
    .map((line) => {
      const i = line.indexOf("=");
      return [line.slice(0, i), line.slice(i + 1).replace(/^["']|["']$/g, "")];
    }),
);

const dbUrl = env.DATABASE_URL.replace(/\?.*$/, "").replace("&uselibpqcompat=true", "");
const rows = execFileSync("psql", [dbUrl, "-tAc", "select project_id, page_id, page_name, page_access_token from meta_connections order by project_id"], { encoding: "utf8" })
  .trim()
  .split("\n")
  .filter(Boolean);

const key = env.TOKEN_ENCRYPTION_KEY
  ? Buffer.from(env.TOKEN_ENCRYPTION_KEY, "hex")
  : crypto.createHash("sha256").update(env.SESSION_SECRET).digest();

function decrypt(encrypted) {
  const [iv, tag, payload] = encrypted.split(":");
  const d = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "hex"));
  d.setAuthTag(Buffer.from(tag, "hex"));
  return Buffer.concat([d.update(Buffer.from(payload, "hex")), d.final()]).toString();
}

const FIELDS = "id,name,business,owner_business,global_brand_page_name,parent_page";

for (const row of rows) {
  const [projectId, pageId, pageName, encrypted] = row.split("|");
  const token = decrypt(encrypted);
  const res = await fetch(
    `https://graph.facebook.com/v21.0/${pageId}?fields=${FIELDS}&access_token=${encodeURIComponent(token)}`,
  );
  console.log(`project=${projectId} page=${pageId} (${pageName}) status=${res.status}`);
  console.log("  " + (await res.text()).slice(0, 400));
}
