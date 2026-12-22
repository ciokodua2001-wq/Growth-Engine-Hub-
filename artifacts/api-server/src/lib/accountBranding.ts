import { db, accountBrandingTable, type AccountBranding } from "@workspace/db";
import { eq } from "drizzle-orm";

/**
 * Load the persistent account-owner branding for a subscription-owning account.
 * Returns null when none is configured. Keyed by the owning user id so branding
 * inherits automatically across every eligible project the account owns.
 */
export async function getAccountBranding(userId: string | null | undefined): Promise<AccountBranding | null> {
  if (!userId) return null;
  const [row] = await db.select().from(accountBrandingTable).where(eq(accountBrandingTable.userId, userId));
  return row ?? null;
}

/** Normalized payload exposed to clients (never leaks internal ids/timestamps). */
export function accountBrandingPayload(b: AccountBranding | null) {
  return {
    companyName: b?.companyName ?? null,
    logoUrl: b?.logoUrl ?? null,
    primaryColor: b?.primaryColor ?? null,
    secondaryColor: b?.secondaryColor ?? null,
    website: b?.website ?? null,
    email: b?.email ?? null,
    phone: b?.phone ?? null,
    footer: b?.footer ?? null,
  };
}
