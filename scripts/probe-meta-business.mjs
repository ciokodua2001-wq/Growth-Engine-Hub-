// One-off probe: resolve the Business ID behind the connected Facebook Page so
// the Meta Business Suite composer can be opened with real asset context.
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
const row = execFileSync("psql", [dbUrl, "-tAc", "select page_id, page_access_token, page_name from meta_connections order by id desc limit 1"], { encoding: "utf8" }).trim();
const [pageId, encrypted, pageName] = row.split("|");

const key = env.TOKEN_ENCRYPTION_KEY
  ? Buffer.from(env.TOKEN_ENCRYPTION_KEY, "hex")
  : crypto.createHash("sha256").update(env.SESSION_SECRET).digest();

const [iv, tag, payload] = encrypted.split(":");
const decipher = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "hex"));
decipher.setAuthTag(Buffer.from(tag, "hex"));
const token = Buffer.concat([decipher.update(Buffer.from(payload, "hex")), decipher.final()]).toString();

const res = await fetch(
  `https://graph.facebook.com/v21.0/${pageId}?fields=id,name,business&access_token=${encodeURIComponent(token)}`,
);
console.log("PAGE_NAME=" + pageName);
console.log("PAGE_ID=" + pageId);
console.log("GRAPH_STATUS=" + res.status);
console.log("GRAPH_BODY=" + (await res.text()));
