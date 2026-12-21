import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useParams } from "wouter";
import { Zap, Plus, AlertTriangle, Clock, ShoppingBag, ChevronDown, ChevronUp, History, LayoutTemplate } from "lucide-react";
import { useToast } from "@/hooks/use-toast";

interface VideoWalletBalance {
  monthlySecondsTotal: number;
  monthlySecondsUsed: number;
  monthlySecondsRemaining: number;
  purchasedSecondsRemaining: number;
  purchasedBlueprints: number;
  totalPurchasedBlueprints: number;
  totalRemaining: number;
  plan: string;
  billingPeriodStart: string | null;
  totalPurchasedSeconds: number;
  totalRenderedSeconds: number;
  lastResetAt: string;
}

interface CreditBundle {
  seconds: number;
  blueprints: number;
  priceUsd: number;
  label: string;
  minutes: number;
  equivalent15s: number;
  savingsPct: number;
  highlight?: "recommended" | "best-value";
}

interface SubscriptionInfo {
  periodStart: string | null;
  periodEnd: string | null;
  cancelAtPeriodEnd: boolean;
  status: string;
}

interface WalletData {
  balance: VideoWalletBalance;
  lowMonthlyBalance: boolean;
  pctMonthlyLeft: number;
  bundles: CreditBundle[];
  retailPricePerSecond: number;
  monthlyBlueprints: { allocation: number; used: number; remaining: number };
  subscription?: SubscriptionInfo | null;
}

interface WalletLog {
  id: number;
  type: string;
  secondsChanged: number;
  description: string;
  amountPaidUsd: number | null;
  createdAt: string;
}

function fmtSec(s: number): string {
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return rem > 0 ? `${m}m ${rem}s` : `${m}m`;
}

function fmtDate(iso: string | null): string {
  if (!iso) return "";
  try {
    const d = new Date(iso);
    return d.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
  } catch {
    return "";
  }
}

function Bar({ pct, low }: { pct: number; low: boolean }) {
  const color = pct <= 10 ? "#ef4444" : low ? "#f59e0b" : "#00E676";
  return (
    <div className="w-full h-1.5 rounded-full" style={{ background: "rgba(255,255,255,0.08)" }}>
      <div
        className="h-1.5 rounded-full transition-all duration-700"
        style={{ width: `${Math.min(100, Math.max(0, pct))}%`, background: color }}
      />
    </div>
  );
}

function PurchaseModal({ bundles, onClose, projectId }: { bundles: CreditBundle[]; onClose: () => void; projectId?: number }) {
  const [selected, setSelected] = useState<number | null>(null);
  const [loading, setLoading]   = useState(false);
  const [err, setErr]           = useState("");

  const selectedBundle = bundles.find((b) => b.seconds === selected) ?? null;

  async function purchase() {
    if (selected === null) return;
    setLoading(true);
    setErr("");
    try {
      const res = await fetch("/api/stripe/checkout/video-credits", {
        method:      "POST",
        credentials: "include",
        headers:     { "Content-Type": "application/json" },
        body:        JSON.stringify({ seconds: selected, projectId }),
      });
      if (!res.ok) {
        const j = await res.json().catch(() => ({})) as { error?: string };
        throw new Error(j.error ?? "Failed to create checkout session");
      }
      const { url } = await res.json() as { url: string };
      window.location.href = url;
    } catch (e: unknown) {
      setErr(e instanceof Error ? e.message : "Something went wrong");
      setLoading(false);
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 overflow-y-auto"
      style={{ background: "rgba(0,0,0,0.75)" }}
      onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}
    >
      <div
        className="w-full max-w-sm rounded-2xl border border-white/10 p-6 space-y-5"
        style={{ background: "#0d1b2e" }}
      >
        <div>
          <div className="text-white font-bold text-lg">Add Video Time</div>
          <div className="text-white/40 text-xs mt-0.5">One-time purchase · Purchased seconds never expire</div>
        </div>

        <div className="space-y-2">
          {bundles.map((b) => {
            const isSel = selected === b.seconds;
            return (
              <button
                key={b.seconds}
                onClick={() => setSelected(b.seconds)}
                className="w-full flex items-center justify-between px-4 py-3 rounded-xl border transition-all text-left"
                style={{
                  background: isSel ? "rgba(0,230,118,0.08)" : "rgba(255,255,255,0.03)",
                  borderColor: isSel ? "rgba(0,230,118,0.4)" : "rgba(255,255,255,0.08)",
                }}
              >
                <div className="flex items-center gap-3 min-w-0">
                  <div className="w-7 h-7 rounded-full flex items-center justify-center shrink-0" style={{ background: "rgba(0,230,118,0.12)" }}>
                    <Clock className="w-3.5 h-3.5" style={{ color: "#00E676" }} />
                  </div>
                  <div className="min-w-0">
                    <div className="text-white text-sm font-semibold flex items-center gap-1.5">
                      {b.label}
                      {b.highlight === "recommended" && (
                        <span className="text-[9px] font-bold px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-400">Recommended</span>
                      )}
                      {b.highlight === "best-value" && (
                        <span className="text-[9px] font-bold px-1.5 py-0.5 rounded bg-cyan-500/15 text-cyan-300">Best Value</span>
                      )}
                    </div>
                    <div className="text-white/35 text-xs">
                      {b.equivalent15s} × 15s videos · +{b.blueprints} blueprints
                    </div>
                  </div>
                </div>
                <div className="text-right shrink-0">
                  <div className="text-white font-bold">${b.priceUsd.toFixed(0)}</div>
                  <div className="text-white/30 text-[10px]">${(b.priceUsd / b.seconds).toFixed(2)}/s</div>
                </div>
              </button>
            );
          })}
        </div>

        {selectedBundle && (
          <div className="px-3 py-2.5 rounded-lg text-xs flex items-center justify-between" style={{ background: "rgba(0,212,255,0.06)", border: "1px solid rgba(0,212,255,0.12)" }}>
            <span className="text-white/40">Summary</span>
            <span className="text-white font-semibold">
              {selectedBundle.equivalent15s} × 15s videos · ${selectedBundle.priceUsd.toFixed(0)} one-time
            </span>
          </div>
        )}

        {err && <p className="text-red-400 text-sm">{err}</p>}

        <div className="flex gap-3">
          <button
            onClick={onClose}
            className="flex-1 py-2.5 rounded-xl text-sm font-semibold text-white/50 border border-white/10 hover:text-white transition-all"
          >
            Cancel
          </button>
          <button
            onClick={purchase}
            disabled={selected === null || loading}
            className="flex-1 py-2.5 rounded-xl text-sm font-bold text-black transition-all hover:scale-[1.02] disabled:opacity-40"
            style={{ background: "#00E676" }}
          >
            {loading ? "Redirecting..." : "Buy Now"}
          </button>
        </div>
      </div>
    </div>
  );
}

export default function VideoWalletWidget({ compact = false, projectId }: { compact?: boolean; projectId?: number }) {
  const [showPurchase, setShowPurchase] = useState(false);
  const [expanded, setExpanded]         = useState(false);
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const params = useParams<{ projectId?: string }>();
  const resolvedProjectId = projectId ?? (params.projectId ? parseInt(params.projectId, 10) : undefined);

  const { data, isLoading, error } = useQuery<WalletData>({
    queryKey: ["/api/video-wallet"],
    queryFn: async () => {
      const res = await fetch("/api/video-wallet", { credentials: "include" });
      if (!res.ok) throw new Error("Failed to load wallet");
      return res.json() as Promise<WalletData>;
    },
    staleTime: 30_000,
    refetchInterval: 60_000,
  });

  const { data: logs } = useQuery<WalletLog[]>({
    queryKey: ["/api/video-wallet/logs"],
    queryFn: async () => {
      const res = await fetch("/api/video-wallet/logs", { credentials: "include" });
      if (!res.ok) return [];
      return res.json() as Promise<WalletLog[]>;
    },
    staleTime: 30_000,
  });

  // Handle Stripe Checkout return. Success is never announced from URL params
  // alone: we poll the server-verified reconcile endpoint until the webhook
  // has actually credited the wallet (bounded retries), then refresh balances.
  useEffect(() => {
    const sp = new URLSearchParams(window.location.search);
    const credits = sp.get("credits");
    const sessionId = sp.get("session_id");
    const seconds = sp.get("seconds");

    if (credits) {
      const u = new URL(window.location.href);
      u.searchParams.delete("credits");
      u.searchParams.delete("seconds");
      u.searchParams.delete("session_id");
      window.history.replaceState({}, "", u.pathname + u.search);
    }

    if (credits === "cancelled") {
      toast({ title: "Checkout cancelled", description: "No payment was taken." });
      return;
    }
    if (credits !== "success") return;

    if (!sessionId) {
      // No verified checkout session id -> never announce success.
      toast({ title: "Payment status unavailable", description: "We couldn't verify this payment. Your balance will update once confirmed." });
      return;
    }

    let attempts = 0;
    const maxAttempts = 10;
    toast({ title: "Confirming payment", description: "Verifying your purchase…" });
    const poll = setInterval(async () => {
      attempts += 1;
      try {
        const r = await fetch(`/api/stripe/checkout/video-credits/verify?session_id=${encodeURIComponent(sessionId)}`, { credentials: "include" });
        if (r.ok) {
          const v = await r.json() as { paid?: boolean; fulfilled?: boolean; creditedSeconds?: number };
          if (v.fulfilled) {
            clearInterval(poll);
            toast({ title: "Payment confirmed", description: `${fmtSec(v.creditedSeconds ?? 0)} of video time added.` });
            queryClient.invalidateQueries({ queryKey: ["/api/video-wallet"] });
            queryClient.invalidateQueries({ queryKey: ["/api/video-wallet/logs"] });
            return;
          }
        }
      } catch {
        /* transient */
      }
      if (attempts >= maxAttempts) {
        clearInterval(poll);
        toast({ title: "Payment processing", description: "Your payment is being confirmed. Your balance will update shortly." });
      }
    }, 2000);
    return () => clearInterval(poll);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (isLoading || error || !data) return null;

  const { balance, lowMonthlyBalance, pctMonthlyLeft, bundles, monthlyBlueprints } = data;
  const totalRemaining = balance.totalRemaining;
  const hasPurchased   = balance.purchasedSecondsRemaining > 0;
  const purchasedBlueprints = balance.purchasedBlueprints ?? 0;
  const monthlyBlueprintsRemaining = monthlyBlueprints?.remaining ?? 0;
  const monthlyBlueprintsAllocation = monthlyBlueprints?.allocation ?? 0;
  const totalBlueprints = monthlyBlueprintsRemaining + purchasedBlueprints;
  const estRemainingVideos = Math.floor(totalRemaining / 15);

  // Authoritative renewal/expiration from subscription fields (never invented).
  const sub = data.subscription;
  const periodEnd = sub?.periodEnd ? new Date(sub.periodEnd) : null;
  const cancelScheduled = !!sub?.cancelAtPeriodEnd;
  const renewsAt = periodEnd;

  const purchases = (logs ?? []).filter((l) => l.type === "purchased_credit").slice(0, 5);

  if (compact) {
    return (
      <>
        <button
          onClick={() => setShowPurchase(true)}
          className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold border transition-all hover:scale-[1.02]"
          style={{
            background:   totalRemaining === 0 ? "rgba(239,68,68,0.12)" : "rgba(0,230,118,0.08)",
            borderColor:  totalRemaining === 0 ? "rgba(239,68,68,0.3)"  : "rgba(0,230,118,0.25)",
            color:        totalRemaining === 0 ? "#ef4444"              : "#00E676",
          }}
        >
          <Zap className="w-3 h-3" />
          {fmtSec(totalRemaining)} left
          {lowMonthlyBalance && <AlertTriangle className="w-3 h-3" />}
        </button>
        {showPurchase && <PurchaseModal bundles={bundles} projectId={resolvedProjectId} onClose={() => setShowPurchase(false)} />}
      </>
    );
  }

  return (
    <>
      <div
        className="rounded-2xl border p-4 space-y-3"
        style={{
          background:  "rgba(255,255,255,0.02)",
          borderColor: lowMonthlyBalance && !hasPurchased
            ? "rgba(245,158,11,0.2)"
            : "rgba(255,255,255,0.07)",
        }}
      >
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <div className="w-7 h-7 rounded-lg flex items-center justify-center" style={{ background: "rgba(0,230,118,0.1)" }}>
              <Zap className="w-3.5 h-3.5" style={{ color: "#00E676" }} />
            </div>
            <div>
              <div className="text-white text-sm font-bold">Video Credits</div>
              <div className="text-white/35 text-[10px]">Monthly allowance + purchased</div>
            </div>
          </div>
          <button onClick={() => setExpanded((v) => !v)} className="text-white/30 hover:text-white/60 transition-colors">
            {expanded ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
          </button>
        </div>

        {/* Monthly pool */}
        <div className="space-y-1.5">
          <div className="flex justify-between items-baseline">
            <span className="text-white/40 text-xs">Monthly</span>
            <span className="text-white text-xs font-semibold">
              {fmtSec(balance.monthlySecondsRemaining)}
              <span className="text-white/30 font-normal"> / {fmtSec(balance.monthlySecondsTotal)}</span>
            </span>
          </div>
          <Bar pct={pctMonthlyLeft} low={lowMonthlyBalance} />
        </div>

        {/* Purchased pool */}
        {hasPurchased && (
          <div className="flex justify-between items-center py-1.5 px-2.5 rounded-lg" style={{ background: "rgba(0,212,255,0.06)", border: "1px solid rgba(0,212,255,0.12)" }}>
            <span className="text-[#00D4FF]/70 text-xs flex items-center gap-1.5">
              <ShoppingBag className="w-3 h-3" /> Purchased credits
            </span>
            <span className="text-[#00D4FF] text-xs font-bold">{fmtSec(balance.purchasedSecondsRemaining)}</span>
          </div>
        )}

        {/* Blueprints */}
        <div className="flex justify-between items-center py-1.5 px-2.5 rounded-lg" style={{ background: "rgba(168,85,247,0.06)", border: "1px solid rgba(168,85,247,0.12)" }}>
          <span className="text-purple-300/70 text-xs flex items-center gap-1.5">
            <LayoutTemplate className="w-3 h-3" /> AI Blueprints
          </span>
          <span className="text-purple-200 text-xs font-bold">{totalBlueprints}</span>
        </div>
        {(monthlyBlueprintsAllocation > 0 || purchasedBlueprints > 0) && (
          <div className="text-[10px] text-white/30 flex justify-between">
            <span>Monthly {monthlyBlueprintsRemaining}/{monthlyBlueprintsAllocation}</span>
            <span>Purchased {purchasedBlueprints}</span>
          </div>
        )}

        {lowMonthlyBalance && !hasPurchased && balance.monthlySecondsTotal > 0 && (
          <div className="flex items-start gap-2 px-2.5 py-2 rounded-lg text-xs" style={{ background: "rgba(245,158,11,0.08)", border: "1px solid rgba(245,158,11,0.15)" }}>
            <AlertTriangle className="w-3.5 h-3.5 text-amber-400 shrink-0 mt-0.5" />
            <span className="text-amber-300/80">
              {balance.monthlySecondsRemaining === 0
                ? "Monthly video allowance used up."
                : `Only ${fmtSec(balance.monthlySecondsRemaining)} left this month.`}{" "}
              Add more seconds to keep creating.
            </span>
          </div>
        )}

        {expanded && (
          <div className="pt-1 space-y-1 text-[10px] text-white/30">
            <div className="flex justify-between">
              <span>Total available</span>
              <span className="text-white/50 font-semibold">{fmtSec(totalRemaining)}</span>
            </div>
            <div className="flex justify-between">
              <span>Estimated capacity</span>
              <span className="text-white/50">~{estRemainingVideos} × 15s videos</span>
            </div>
            <div className="flex justify-between">
              <span>{cancelScheduled ? "Expires" : "Renews"}</span>
              <span className="text-white/50">{renewsAt ? fmtDate(renewsAt.toISOString()) : "On billing period"}</span>
            </div>
            <div className="flex justify-between">
              <span>Plan</span>
              <span className="text-white/50 capitalize">{balance.plan}</span>
            </div>

            {purchases.length > 0 && (
              <div className="pt-2 mt-1 border-t border-white/5">
                <div className="flex items-center gap-1.5 text-white/40 mb-1.5">
                  <History className="w-3 h-3" /> Purchase history
                </div>
                <div className="space-y-1">
                  {purchases.map((p) => (
                    <div key={p.id} className="flex justify-between text-white/40">
                      <span>{p.description}</span>
                      <span className="text-white/50">{p.amountPaidUsd != null ? `$${p.amountPaidUsd.toFixed(0)}` : ""} · {fmtDate(p.createdAt)}</span>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}

        <button
          onClick={() => setShowPurchase(true)}
          className="w-full flex items-center justify-center gap-2 py-2.5 rounded-xl text-sm font-bold text-black transition-all hover:scale-[1.02]"
          style={{ background: "#00E676" }}
        >
          <Plus className="w-4 h-4" />
          Add Video Time
        </button>
        <div className="text-center text-[10px] text-white/35 space-y-0.5">
          <div>Packs from $10 · Additional AI blueprints included</div>
          <div>Unused purchased capacity carries forward</div>
        </div>
      </div>

      {showPurchase && <PurchaseModal bundles={bundles} projectId={resolvedProjectId} onClose={() => setShowPurchase(false)} />}
    </>
  );
}
