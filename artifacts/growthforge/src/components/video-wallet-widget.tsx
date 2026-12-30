import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useParams } from "wouter";
import {
  Zap, Plus, AlertTriangle, Clock, ShoppingBag, ChevronDown, ChevronUp,
  History, LayoutTemplate, Gauge, Info, Film, Check,
} from "lucide-react";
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
  blueprintChanged: number;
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

function fmtLarge(s: number): { value: number; unit: string } {
  if (s < 60) return { value: s, unit: "seconds" };
  const m = Math.floor(s / 60);
  const rem = s % 60;
  if (rem === 0) return { value: m, unit: "min" };
  return { value: m, unit: `min ${rem}s` };
}

function fmtDate(iso: string | null): string {
  if (!iso) return "";
  try {
    return new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
  } catch {
    return "";
  }
}

function Bar({ pct, color, height = 6 }: { pct: number; color: string; height?: number }) {
  return (
    <div className="w-full rounded-full" style={{ background: "rgba(255,255,255,0.08)", height }}>
      <div
        className="rounded-full transition-all duration-700"
        style={{ width: `${Math.min(100, Math.max(0, pct))}%`, background: color, height }}
      />
    </div>
  );
}

function PurchaseModal({
  bundles, onClose, projectId, balance, monthlyBlueprints,
}: {
  bundles: CreditBundle[];
  onClose: () => void;
  projectId?: number;
  balance: VideoWalletBalance;
  monthlyBlueprints: { allocation: number; used: number; remaining: number };
}) {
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
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ seconds: selected, projectId }),
      });
      if (!res.ok) {
        const j = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(j.error ?? "Failed to create checkout session");
      }
      const { url } = (await res.json()) as { url: string };
      window.location.href = url;
    } catch (e: unknown) {
      setErr(e instanceof Error ? e.message : "Something went wrong");
      setLoading(false);
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-start sm:items-center justify-center p-3 sm:p-6 overflow-y-auto"
      style={{ background: "rgba(0,0,0,0.78)" }}
      onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}
    >
      <div
        className="w-full max-w-2xl rounded-2xl border border-white/10 p-5 sm:p-6 space-y-5 my-auto"
        style={{ background: "#0d1b2e" }}
      >
        <div className="flex items-start justify-between gap-3">
          <div>
            <div className="text-white font-bold text-lg">Add Video Time</div>
            <div className="text-white/40 text-xs mt-0.5">One-time purchase · Unused capacity carries forward · No subscription upgrade required</div>
          </div>
          <button onClick={onClose} className="text-white/30 hover:text-white/60 text-xl leading-none">×</button>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
          {bundles.map((b) => {
            const isSel = selected === b.seconds;
            return (
              <button
                key={b.seconds}
                onClick={() => setSelected(b.seconds)}
                className="relative flex items-center justify-between px-4 py-3 rounded-xl border transition-all text-left"
                style={{
                  background: isSel ? "rgba(0,230,118,0.08)" : "rgba(255,255,255,0.03)",
                  borderColor: isSel ? "rgba(0,230,118,0.45)" : "rgba(255,255,255,0.08)",
                }}
              >
                <div className="flex items-center gap-3 min-w-0">
                  <div className="w-8 h-8 rounded-lg flex items-center justify-center shrink-0" style={{ background: "rgba(0,230,118,0.12)" }}>
                    {isSel ? <Check className="w-4 h-4" style={{ color: "#00E676" }} /> : <Clock className="w-4 h-4" style={{ color: "#00E676" }} />}
                  </div>
                  <div className="min-w-0">
                    <div className="text-white text-sm font-semibold flex items-center gap-1.5 flex-wrap">
                      {b.label}
                      {b.highlight === "recommended" && (
                        <span className="text-[9px] font-bold px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-400">Recommended</span>
                      )}
                      {b.highlight === "best-value" && (
                        <span className="text-[9px] font-bold px-1.5 py-0.5 rounded bg-cyan-500/15 text-cyan-300">Best Value</span>
                      )}
                    </div>
                    <div className="text-white/35 text-xs">
                      {b.minutes} min video · +{b.blueprints} blueprints
                    </div>
                    {b.savingsPct > 0 && <div className="text-[10px] text-emerald-300/70">Save {b.savingsPct}%</div>}
                  </div>
                </div>
                <div className="text-right shrink-0">
                  <div className="text-white font-bold">${b.priceUsd.toFixed(0)}</div>
                </div>
              </button>
            );
          })}
        </div>

        {selectedBundle && (
          <div className="px-3 py-2.5 rounded-lg text-xs space-y-1.5" style={{ background: "rgba(0,212,255,0.06)", border: "1px solid rgba(0,212,255,0.12)" }}>
            <div className="flex justify-between text-white/50"><span>Summary</span><span className="text-white font-semibold">${selectedBundle.priceUsd.toFixed(0)} one-time</span></div>
            <div className="flex justify-between text-white/50"><span>Projected video time</span><span className="text-emerald-300 font-semibold">{fmtSec(balance.totalRemaining + selectedBundle.seconds)}</span></div>
            <div className="flex justify-between text-white/50"><span>Projected blueprints</span><span className="text-purple-300 font-semibold">{(monthlyBlueprints.remaining ?? 0) + balance.purchasedBlueprints + selectedBundle.blueprints}</span></div>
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
            {loading ? "Redirecting..." : "Secure Checkout"}
          </button>
        </div>
      </div>
    </div>
  );
}

export default function VideoWalletWidget({
  targetDuration = 45,
  blueprintCount = 5,
  mode = "auto",
  projectId,
}: {
  targetDuration?: number;
  blueprintCount?: number;
  mode?: string;
  projectId?: number;
}) {
  const [showPurchase, setShowPurchase] = useState(false);
  const [showHistory, setShowHistory]   = useState(false);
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

  useEffect(() => {
    const sp = new URLSearchParams(window.location.search);
    const credits = sp.get("credits");
    const sessionId = sp.get("session_id");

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
      toast({ title: "Payment status unavailable", description: "We couldn't verify this payment. Your balance will update once confirmed." });
      return;
    }

    let attempts = 0;
    const maxAttempts = 10;
    toast({ title: "Confirming payment", description: "Verifying your purchase..." });
    const poll = setInterval(async () => {
      attempts += 1;
      try {
        const r = await fetch(`/api/stripe/checkout/video-credits/verify?session_id=${encodeURIComponent(sessionId)}`, { credentials: "include" });
        if (r.ok) {
          const v = (await r.json()) as { paid?: boolean; fulfilled?: boolean; creditedSeconds?: number; creditedBlueprints?: number };
          if (v.fulfilled) {
            clearInterval(poll);
            toast({ title: "Payment confirmed", description: `${fmtSec(v.creditedSeconds ?? 0)} + ${v.creditedBlueprints ?? 0} blueprints added.` });
            queryClient.invalidateQueries({ queryKey: ["/api/video-wallet"] });
            queryClient.invalidateQueries({ queryKey: ["/api/video-wallet/logs"] });
            return;
          }
        }
      } catch { /* transient */ }
      if (attempts >= maxAttempts) {
        clearInterval(poll);
        toast({ title: "Payment processing", description: "Your payment is being confirmed. Balance will update shortly." });
      }
    }, 2000);
    return () => clearInterval(poll);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (isLoading || error || !data) return null;

  const { balance, lowMonthlyBalance, pctMonthlyLeft, bundles, monthlyBlueprints, subscription } = data;
  const totalSeconds = balance.totalRemaining;
  const totalBlueprints = (monthlyBlueprints?.remaining ?? 0) + (balance.purchasedBlueprints ?? 0);
  const hasPurchasedSeconds = balance.purchasedSecondsRemaining > 0;
  const hasPurchasedBlueprints = (balance.purchasedBlueprints ?? 0) > 0;

  const sub = subscription;
  const periodEnd = sub?.periodEnd ? new Date(sub.periodEnd) : null;
  const cancelScheduled = !!sub?.cancelAtPeriodEnd;
  const renewsAt = periodEnd;

  // Estimated capacity for NEW videos: bounded by both blueprints and rendering seconds.
  const dur = Math.max(1, targetDuration || 45);
  const newVideoCapacity = Math.min(totalBlueprints, Math.floor(totalSeconds / dur));

  const purchases = (logs ?? []).filter((l) => l.type === "purchased_credit").slice(0, 8);

  return (
    <>
      <div
        className="w-full rounded-2xl border p-4 sm:p-5"
        style={{
          background: "linear-gradient(135deg, rgba(0,230,118,0.05), rgba(0,212,255,0.03) 40%, rgba(168,85,247,0.05))",
          borderColor: "rgba(0,230,118,0.16)",
        }}
      >
        <div className="flex items-center justify-between mb-3">
          <div className="flex items-center gap-2">
            <div className="w-6 h-6 rounded-lg flex items-center justify-center" style={{ background: "rgba(0,230,118,0.12)" }}>
              <Film className="w-3.5 h-3.5" style={{ color: "#00E676" }} />
            </div>
            <span className="text-white text-sm font-bold tracking-wide">Video Production Wallet</span>
          </div>
          {lowMonthlyBalance && (
            <span className="flex items-center gap-1.5 text-[11px] text-amber-300">
              <AlertTriangle className="w-3.5 h-3.5" /> Low video time
            </span>
          )}
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 gap-3">
          {/* Section 1 - Video Time Available */}
          <section className="rounded-xl p-3.5 border" style={{ background: "rgba(0,230,118,0.04)", borderColor: "rgba(0,230,118,0.14)" }}>
            <div className="flex items-center gap-1.5 text-emerald-300/80 text-[11px] font-semibold uppercase tracking-wider">
              <Zap className="w-3.5 h-3.5" /> Video Time
            </div>
            <div className="mt-2 flex items-baseline gap-1">
              <span className="text-3xl font-black text-white leading-none">{fmtLarge(totalSeconds).value}</span>
              <span className="text-sm text-emerald-300 font-semibold">{fmtLarge(totalSeconds).unit}</span>
            </div>
            <div className="mt-2.5 space-y-1 text-[11px] text-white/45">
              <div className="flex justify-between">
                <span>Monthly</span>
                <span className="text-white/70">{fmtSec(balance.monthlySecondsRemaining)} / {fmtSec(balance.monthlySecondsTotal)}</span>
              </div>
              <Bar pct={pctMonthlyLeft} color="#00E676" height={4} />
              {hasPurchasedSeconds && (
                <div className="flex justify-between pt-0.5">
                  <span className="text-[#00D4FF]/70">Purchased</span>
                  <span className="text-[#00D4FF]">{fmtSec(balance.purchasedSecondsRemaining)}</span>
                </div>
              )}
              <div className="flex justify-between pt-0.5">
                <span>{cancelScheduled ? "Expires" : "Renews"}</span>
                <span className="text-white/70">{renewsAt ? fmtDate(renewsAt.toISOString()) : "Not available"}</span>
              </div>
            </div>
          </section>

          {/* Section 2 - AI Blueprints */}
          <section className="rounded-xl p-3.5 border" style={{ background: "rgba(168,85,247,0.05)", borderColor: "rgba(168,85,247,0.16)" }}>
            <div className="flex items-center gap-1.5 text-purple-300/80 text-[11px] font-semibold uppercase tracking-wider">
              <LayoutTemplate className="w-3.5 h-3.5" /> AI Blueprints
              <span className="relative group cursor-help">
                <Info className="w-3 h-3 text-purple-300/50" />
                <span className="absolute left-0 top-4 z-10 hidden group-hover:block w-48 p-2 rounded-lg text-[10px] text-white/80 bg-black/80 border border-white/10">
                  One blueprint = one new commercial concept. Rendering an existing blueprint costs video time, not another blueprint.
                </span>
              </span>
            </div>
            <div className="mt-2 flex items-baseline gap-1">
              <span className="text-3xl font-black text-white leading-none">{totalBlueprints}</span>
              <span className="text-sm text-purple-300 font-semibold">blueprints</span>
            </div>
            <div className="mt-2.5 space-y-1 text-[11px] text-white/45">
              <div className="flex justify-between">
                <span>Monthly</span>
                <span className="text-white/70">{monthlyBlueprints?.remaining ?? 0} / {monthlyBlueprints?.allocation ?? 0}</span>
              </div>
              <Bar
                pct={monthlyBlueprints?.allocation ? ((monthlyBlueprints.remaining / monthlyBlueprints.allocation) * 100) : 0}
                color="#a855f7"
                height={4}
              />
              <div className="flex justify-between pt-0.5">
                <span className="text-purple-300/60">Purchased</span>
                <span className="text-purple-200">{balance.purchasedBlueprints ?? 0}</span>
              </div>
            </div>
          </section>

          {/* Section 3 - Production Capacity */}
          <section className="rounded-xl p-3.5 border" style={{ background: "rgba(0,212,255,0.04)", borderColor: "rgba(0,212,255,0.14)" }}>
            <div className="flex items-center gap-1.5 text-cyan-300/80 text-[11px] font-semibold uppercase tracking-wider">
              <Gauge className="w-3.5 h-3.5" /> Production Capacity
            </div>
            <div className="mt-2 flex items-baseline gap-1">
              <span className="text-3xl font-black text-white leading-none">{newVideoCapacity}</span>
              <span className="text-sm text-cyan-300 font-semibold">new videos</span>
            </div>
            <div className="mt-2.5 text-[11px] text-white/45 space-y-1">
              <div className="flex justify-between">
                <span>At current duration</span>
                <span className="text-cyan-300 font-semibold">{dur}s</span>
              </div>
              <div className="text-white/35 leading-snug">
                {totalBlueprints === 0 && totalSeconds > 0
                  ? "No new blueprint capacity, but you can still render existing prepared blueprints."
                  : "Estimated for new concepts using remaining blueprints and video time."}
              </div>
            </div>
          </section>

          {/* Section 4 - Add Video Time */}
          <section className="rounded-xl p-3.5 border flex flex-col justify-between" style={{ background: "rgba(0,230,118,0.04)", borderColor: "rgba(0,230,118,0.14)" }}>
            <div>
              <div className="flex items-center gap-1.5 text-emerald-300/80 text-[11px] font-semibold uppercase tracking-wider">
                <Plus className="w-3.5 h-3.5" /> More Capacity
              </div>
              <p className="mt-2 text-[11px] text-white/45 leading-snug">
                Packs from <span className="text-white font-semibold">$10</span>. Additional AI blueprints included. Your monthly allowance resets each billing cycle; purchased seconds carry forward and do not expire.
              </p>
            </div>
            <div className="mt-3 space-y-2">
              <button
                onClick={() => setShowPurchase(true)}
                className="w-full flex items-center justify-center gap-2 py-2.5 rounded-xl text-sm font-bold text-black transition-all hover:scale-[1.02]"
                style={{ background: "#00E676" }}
              >
                <Plus className="w-4 h-4" /> Add Video Time
              </button>
              <button
                onClick={() => setShowHistory((v) => !v)}
                className="w-full flex items-center justify-center gap-1.5 text-[11px] text-white/40 hover:text-white/70 transition-colors"
              >
                <History className="w-3 h-3" /> Purchase history {showHistory ? <ChevronUp className="w-3 h-3" /> : <ChevronDown className="w-3 h-3" />}
              </button>
            </div>
          </section>
        </div>

        {/* Purchase history (expandable) */}
        {showHistory && (
          <div className="mt-3 pt-3 border-t border-white/5 space-y-1 text-[11px]">
            {purchases.length === 0 ? (
              <div className="text-white/35">No purchases yet.</div>
            ) : (
              purchases.map((p) => (
                <div key={p.id} className="flex justify-between text-white/40">
                  <span>{p.description}</span>
                  <span className="text-white/55">{p.amountPaidUsd != null ? `$${p.amountPaidUsd.toFixed(0)}` : ""} · {fmtDate(p.createdAt)}</span>
                </div>
              ))
            )}
          </div>
        )}

        {/* Batch consumption preview */}
        {mode !== "my_script" && (
          <div className="mt-3 pt-3 border-t border-white/5 flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-white/45">
            <span>
              <span className="text-white font-semibold">{blueprintCount}</span> blueprint{blueprintCount !== 1 ? "s" : ""} required · <span className="text-white font-semibold">{fmtSec(blueprintCount * dur)}</span> of video time if all {blueprintCount} are rendered
            </span>
            <span className="text-white/30">Blueprints don't deduct rendering time until rendered.</span>
          </div>
        )}
      </div>

      {showPurchase && (
        <PurchaseModal
          bundles={bundles}
          projectId={resolvedProjectId}
          balance={balance}
          monthlyBlueprints={monthlyBlueprints}
          onClose={() => setShowPurchase(false)}
        />
      )}
    </>
  );
}
