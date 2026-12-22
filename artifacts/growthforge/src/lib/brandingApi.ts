export interface AccountBrandingPayload {
  companyName: string | null;
  logoUrl: string | null;
  primaryColor: string | null;
  secondaryColor: string | null;
  website: string | null;
  email: string | null;
  phone: string | null;
  footer: string | null;
}

export interface AccountBrandingResponse {
  eligible: boolean;
  plan: string;
  branding: AccountBrandingPayload;
}

async function json<T>(r: Response): Promise<T> {
  if (!r.ok) {
    let message = `Request failed (${r.status})`;
    try {
      const body = (await r.json()) as { error?: string };
      if (body && typeof body.error === "string") message = body.error;
    } catch {
      /* non-JSON error body */
    }
    throw new Error(message);
  }
  return (await r.json()) as T;
}

export function getAccountBranding(): Promise<AccountBrandingResponse> {
  return fetch("/api/account/branding", { credentials: "include" }).then((r) => json<AccountBrandingResponse>(r));
}

export function saveAccountBranding(payload: Partial<AccountBrandingPayload>): Promise<{ ok: boolean; branding: AccountBrandingPayload }> {
  return fetch("/api/account/branding", {
    method: "PUT",
    credentials: "include",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  }).then((r) => json<{ ok: boolean; branding: AccountBrandingPayload }>(r));
}

export function resetAccountBranding(): Promise<{ ok: boolean; branding: AccountBrandingPayload }> {
  return fetch("/api/account/branding", { method: "DELETE", credentials: "include" }).then((r) =>
    json<{ ok: boolean; branding: AccountBrandingPayload }>(r),
  );
}

export function requestAccountLogoUpload(): Promise<{ uploadURL: string; objectPath: string }> {
  return fetch("/api/account/branding/logo", { method: "POST", credentials: "include" }).then((r) =>
    json<{ uploadURL: string; objectPath: string }>(r),
  );
}

export function confirmAccountLogoUpload(objectPath: string): Promise<{ ok: boolean; logoUrl: string }> {
  return fetch("/api/account/branding/logo/confirm", {
    method: "POST",
    credentials: "include",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ objectPath }),
  }).then((r) => json<{ ok: boolean; logoUrl: string }>(r));
}

/** Two-step logo upload: request a presigned PUT URL, upload the file, then confirm. */
export async function uploadAccountLogo(file: File): Promise<string> {
  const { uploadURL, objectPath } = await requestAccountLogoUpload();
  const put = await fetch(uploadURL, {
    method: "PUT",
    headers: { "content-type": file.type || "application/octet-stream" },
    body: file,
  });
  if (!put.ok) throw new Error(`Logo upload failed (${put.status})`);
  const res = await confirmAccountLogoUpload(objectPath);
  return res.logoUrl;
}

/**
 * The logo is stored as an internal "/objects/<entityId>" reference (used by the
 * PDF renderer). Browsers must fetch it through the authenticated storage
 * endpoint instead, so map /objects/* -> /api/storage/objects/* for <img src>.
 */
export function logoDisplayUrl(logoUrl: string | null | undefined): string | null {
  if (!logoUrl) return null;
  if (logoUrl.startsWith("/objects/")) return `/api/storage/objects/${logoUrl.slice("/objects/".length)}`;
  return logoUrl;
}
