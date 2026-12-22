import { pgTable, text, timestamp } from "drizzle-orm/pg-core";
import { usersTable } from "./users";

/**
 * Persistent account-owner white-label branding (Growth/Agency subscribers).
 * Keyed by the SUBSCRIPTION-OWNING account (userId), independent of any single
 * project, so it inherits automatically across every eligible project the
 * account owns unless a project carries its own explicit report-branding
 * override. This is the "marketer/agency" identity - distinct from a project's
 * "client" identity.
 */
export const accountBrandingTable = pgTable("account_branding", {
  userId: text("user_id")
    .primaryKey()
    .references(() => usersTable.id, { onDelete: "cascade" }),
  companyName: text("company_name"),
  logoUrl: text("logo_url"),
  primaryColor: text("primary_color"),
  secondaryColor: text("secondary_color"),
  website: text("website"),
  email: text("email"),
  phone: text("phone"),
  footer: text("footer"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date()),
});

export type AccountBranding = typeof accountBrandingTable.$inferSelect;
export type InsertAccountBranding = typeof accountBrandingTable.$inferInsert;
