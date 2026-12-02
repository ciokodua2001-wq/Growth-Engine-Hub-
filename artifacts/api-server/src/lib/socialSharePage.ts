import crypto from "node:crypto";

/**
 * Public share pages exist so users can hand a generated post to a platform's
 * own composer (Facebook, X, LinkedIn) with the creative and caption intact.
 * Those platforms build their preview from Open Graph tags on a public URL,
 * so the page must be reachable without a session - but it must not expose
 * every draft in the database, hence the signed token.
 */
function getSecret(): string {
  const secret =
    process.env.SOCIAL_SHARE_SECRET ??
    process.env.TOKEN_ENCRYPTION_KEY ??
    process.env.SESSION_SECRET;
  if (!secret) {
    throw new Error("Cannot sign social share links: set SOCIAL_SHARE_SECRET, TOKEN_ENCRYPTION_KEY or SESSION_SECRET.");
  }
  return secret;
}

export function signSocialShareToken(postId: number): string {
  return crypto
    .createHmac("sha256", getSecret())
    .update(`social-post-share:${postId}`)
    .digest("base64url")
    .slice(0, 32);
}

export function verifySocialShareToken(postId: number, token: string | undefined): boolean {
  if (!token) return false;
  let expected: string;
  try {
    expected = signSocialShareToken(postId);
  } catch {
    return false;
  }
  const a = Buffer.from(token);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export interface SocialSharePageInput {
  caption: string;
  hashtags?: string | null;
  cta?: string | null;
  imageUrl?: string | null;
  platform: string;
  /**
   * The client's own brand. Platforms print this on the link card, so it must
   * never fall back to GrowthForge - the audience should only ever see the
   * business that is posting.
   */
  siteName?: string | null;
}

/**
 * Renders the public page a platform crawler reads. The visible body mirrors
 * what the crawler sees so a human opening the link sees the same post.
 */
export function renderSocialShareHtml(input: SocialSharePageInput): string {
  const fullText = [input.caption, input.hashtags, input.cta].filter(Boolean).join("\n\n");
  const title = input.caption.split(/[.!?]\s/)[0]?.slice(0, 90) || `${input.platform} post`;
  const description = fullText.slice(0, 300);
  const siteName = input.siteName?.trim() || "";
  const esc = escapeHtml;
  const image = input.imageUrl ? esc(input.imageUrl) : "";

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>${esc(title)}</title>
<meta property="og:type" content="article" />
${siteName ? `<meta property="og:site_name" content="${esc(siteName)}" />` : ""}
<meta property="og:title" content="${esc(title)}" />
<meta property="og:description" content="${esc(description)}" />
${image ? `<meta property="og:image" content="${image}" />\n<meta property="og:image:alt" content="${esc(title)}" />\n<meta name="twitter:card" content="summary_large_image" />\n<meta name="twitter:image" content="${image}" />` : `<meta name="twitter:card" content="summary" />`}
<meta name="twitter:title" content="${esc(title)}" />
<meta name="twitter:description" content="${esc(description)}" />
<style>
  :root { color-scheme: dark; }
  body { margin:0; font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif; background:#0b1220; color:#e8eefc; }
  main { max-width:640px; margin:0 auto; padding:28px 20px 56px; }
  h1 { font-size:15px; letter-spacing:.02em; color:#e8eefc; font-weight:700; margin:0 0 4px; }
  img { width:100%; border-radius:14px; display:block; margin:16px 0; }
  p { line-height:1.6; white-space:pre-wrap; font-size:15px; }
</style>
</head>
<body>
<main>
  ${siteName ? `<h1>${esc(siteName)}</h1>` : ""}
  ${image ? `<img src="${image}" alt="${esc(title)}" />` : ""}
  <p>${esc(fullText)}</p>
</main>
</body>
</html>`;
}
