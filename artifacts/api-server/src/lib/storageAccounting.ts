import { db } from "@workspace/db";
import {
  storageUsageTable,
  featureFlagsTable,
  storageAlertsTable,
  projectsTable,
  assetsTable,
  videosTable,
  commercialAssembliesTable,
  usersTable,
} from "@workspace/db";
import { eq, and, sum, inArray, isNull, desc } from "drizzle-orm";

/** Per-plan centralized workspace storage allowance (GB). Storage does not reset monthly. */
export const STORAGE_LIMITS_GB: Record<string, number> = {
  trial: 0,
  starter: 5,
  "get-going": 15,
  growth: 50,
  agency: 150,
};

export function gbToBytes(gb: number): number {
  return gb * 1024 * 1024 * 1024;
}

export function getStorageLimitBytes(plan: string): number {
  return gbToBytes(STORAGE_LIMITS_GB[plan] ?? STORAGE_LIMITS_GB.starter);
}

// ── Feature flags ─────────────────────────────────────────────────────────────

const STORAGE_FLAG_DEFAULTS: Record<string, boolean> = {
  storage_tracking_enabled: true, // DEV: tracking ON first
  storage_quota_enforcement: false, // enforcement stays OFF until accounting is validated
  storage_auto_delete: false, // NO automated deletion authorized
};

export interface StorageFeatureFlags {
  trackingEnabled: boolean;
  enforcementEnabled: boolean;
  autoDeleteEnabled: boolean;
}

export async function getStorageFeatureFlags(): Promise<StorageFeatureFlags> {
  const rows = await db.select().from(featureFlagsTable);
  const byName = new Map<string, boolean>();
  for (const r of rows) byName.set(r.name, r.enabled);
  const get = (name: string) => byName.get(name) ?? STORAGE_FLAG_DEFAULTS[name] ?? false;
  return {
    trackingEnabled: get("storage_tracking_enabled"),
    enforcementEnabled: get("storage_quota_enforcement"),
    autoDeleteEnabled: get("storage_auto_delete"),
  };
}

export async function setStorageFeatureFlag(name: string, enabled: boolean): Promise<void> {
  await db
    .insert(featureFlagsTable)
    .values({ name, label: name, enabled, updatedAt: new Date() })
    .onConflictDoUpdate({ target: featureFlagsTable.name, set: { enabled, updatedAt: new Date() } });
}

// ── Accounting ────────────────────────────────────────────────────────────────

/**
 * Sum completed customer asset sizes for a subscription holder:
 *  - assetsTable.fileSize (images, ad creatives, logos, uploads)
 *  - commercialAssembliesTable.fileSizeBytes for status === "complete" (videos)
 * Excludes temporary render jobs, failed assemblies, thumbnails, previews,
 * backups and system files (none of those carry a size in the counted tables).
 */
export async function computeUsedBytes(userId: string): Promise<number> {
  const projects = await db
    .select({ id: projectsTable.id })
    .from(projectsTable)
    .where(and(eq(projectsTable.ownerId, userId), isNull(projectsTable.deletedAt)));
  const projectIds = projects.map((p) => p.id);
  if (projectIds.length === 0) return 0;

  let used = 0;

  const assetRows = await db
    .select({ s: sum(assetsTable.fileSize) })
    .from(assetsTable)
    .where(inArray(assetsTable.projectId, projectIds));
  used += Number(assetRows[0]?.s ?? 0);

  const videoRows = await db
    .select({ id: videosTable.id })
    .from(videosTable)
    .where(inArray(videosTable.projectId, projectIds));
  const videoIds = videoRows.map((v) => v.id);
  if (videoIds.length > 0) {
    const assemblyRows = await db
      .select({ s: sum(commercialAssembliesTable.fileSizeBytes) })
      .from(commercialAssembliesTable)
      .where(
        and(
          inArray(commercialAssembliesTable.videoId, videoIds),
          eq(commercialAssembliesTable.status, "complete"),
        ),
      );
    used += Number(assemblyRows[0]?.s ?? 0);
  }

  return used;
}

export async function recomputeStorageUsage(userId: string): Promise<number> {
  const usedBytes = await computeUsedBytes(userId);
  await db
    .insert(storageUsageTable)
    .values({ userId, usedBytes, updatedAt: new Date() })
    .onConflictDoUpdate({
      target: storageUsageTable.userId,
      set: { usedBytes, updatedAt: new Date() },
    });
  return usedBytes;
}

async function maybeRaiseAlerts(userId: string, usedBytes: number, limitBytes: number): Promise<void> {
  if (limitBytes <= 0) return;
  const pct = (usedBytes / limitBytes) * 100;
  // Raise only the highest crossed threshold (100 > 90 > 75), once each.
  for (const threshold of [100, 90, 75]) {
    if (pct >= threshold) {
      const existing = await db
        .select()
        .from(storageAlertsTable)
        .where(and(eq(storageAlertsTable.userId, userId), eq(storageAlertsTable.level, String(threshold))));
      if (existing.length === 0) {
        await db.insert(storageAlertsTable).values({
          userId,
          level: String(threshold),
          usedBytes,
          limitBytes,
          createdAt: new Date(),
        });
      }
      break;
    }
  }
}

export interface StorageUsage {
  usedBytes: number;
  limitBytes: number;
  percentage: number;
  plan: string;
  flags: StorageFeatureFlags;
  alerts: Array<{ level: string; usedBytes: number; limitBytes: number; createdAt: Date }>;
  overLimit: boolean;
}

export async function getStorageUsage(userId: string): Promise<StorageUsage> {
  const [user] = await db.select({ plan: usersTable.plan }).from(usersTable).where(eq(usersTable.id, userId));
  const plan = user?.plan ?? "trial";
  const limitBytes = getStorageLimitBytes(plan);
  const flags = await getStorageFeatureFlags();

  let usedBytes = 0;
  if (flags.trackingEnabled) {
    usedBytes = await recomputeStorageUsage(userId);
  } else {
    const [row] = await db.select().from(storageUsageTable).where(eq(storageUsageTable.userId, userId));
    usedBytes = row?.usedBytes ?? 0;
  }

  const percentage = limitBytes > 0 ? (usedBytes / limitBytes) * 100 : (usedBytes > 0 ? 100 : 0);

  if (flags.trackingEnabled) {
    await maybeRaiseAlerts(userId, usedBytes, limitBytes);
  }

  const alertRows = await db
    .select()
    .from(storageAlertsTable)
    .where(eq(storageAlertsTable.userId, userId))
    .orderBy(desc(storageAlertsTable.createdAt))
    .limit(20);
  const alerts = alertRows.map((a) => ({
    level: a.level,
    usedBytes: a.usedBytes,
    limitBytes: a.limitBytes,
    createdAt: a.createdAt,
  }));

  return {
    usedBytes,
    limitBytes,
    percentage: Math.round(percentage * 100) / 100,
    plan,
    flags,
    alerts,
    overLimit: flags.enforcementEnabled && limitBytes > 0 && usedBytes > limitBytes,
  };
}
