"use client"

import { useEffect, useState } from "react";

interface StorageUsage {
  usedBytes: number;
  limitBytes: number;
  percentage: number;
  plan: string;
  flags: { trackingEnabled: boolean; enforcementEnabled: boolean; autoDeleteEnabled: boolean };
  alerts: Array<{ level: string; usedBytes: number; limitBytes: number; createdAt: string }>;
  overLimit: boolean;
}

function formatBytes(bytes: number): string {
  if (!bytes) return "0 GB";
  const gb = bytes / (1024 ** 3);
  return gb >= 10 ? `${gb.toFixed(0)} GB` : `${gb.toFixed(1)} GB`;
}

function barColor(pct: number): string {
  if (pct >= 100) return "bg-red-500";
  if (pct >= 90) return "bg-amber-500";
  if (pct >= 75) return "bg-yellow-500";
  return "bg-emerald-500";
}

/** Shared Cloud Storage usage indicator (sidebar + Asset Library + settings). */
export function StorageIndicator({ compact = false }: { compact?: boolean }) {
  const [usage, setUsage] = useState<StorageUsage | null>(null);
  const [error, setError] = useState(false);

  useEffect(() => {
    let active = true;
    fetch("/api/storage/usage", { credentials: "include" })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
      .then((d) => {
        if (active) setUsage(d);
      })
      .catch(() => {
        if (active) setError(true);
      });
    return () => {
      active = false;
    };
  }, []);

  if (error) return null; // non-critical indicator: hide silently on failure
  if (!usage) {
    return <div className={compact ? "h-1.5 w-full animate-pulse rounded-full bg-muted" : "h-2 w-full animate-pulse rounded-full bg-muted"} />;
  }

  const pct = Math.min(100, Math.max(0, usage.percentage));
  const color = barColor(pct);
  const hasAlert = usage.alerts.length > 0;
  const highestAlert = hasAlert ? Math.max(...usage.alerts.map((a) => Number(a.level))) : 0;

  if (compact) {
    return (
      <div className="w-full space-y-1" title={`Cloud Storage ${formatBytes(usage.usedBytes)} / ${formatBytes(usage.limitBytes)}`}>
        <div className="flex items-center justify-between text-[10px] text-muted-foreground">
          <span>Storage</span>
          <span className={hasAlert ? "text-amber-400" : ""}>
            {formatBytes(usage.usedBytes)} / {formatBytes(usage.limitBytes)}
          </span>
        </div>
        <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
          <div className={`h-1.5 rounded-full ${color}`} style={{ width: `${pct}%` }} />
        </div>
      </div>
    );
  }

  return (
    <div className="w-full space-y-2 rounded-lg border bg-card p-3">
      <div className="flex items-center justify-between text-sm">
        <span className="font-medium">Cloud Storage</span>
        <span className="text-muted-foreground">
          {formatBytes(usage.usedBytes)} / {formatBytes(usage.limitBytes)}
        </span>
      </div>
      <div className="h-2 w-full overflow-hidden rounded-full bg-muted">
        <div className={`h-2 rounded-full ${color}`} style={{ width: `${pct}%` }} />
      </div>
      <div className="flex items-center justify-between text-xs text-muted-foreground">
        <span>{usage.percentage.toFixed(1)}% used</span>
        <span className="capitalize">{usage.limitBytes > 0 ? `${usage.plan} plan` : "No storage allowance"}</span>
      </div>
      {hasAlert && (
        <p className="text-xs text-amber-500">
          Storage at {highestAlert}% - review your usage to avoid interruptions.
        </p>
      )}
    </div>
  );
}
