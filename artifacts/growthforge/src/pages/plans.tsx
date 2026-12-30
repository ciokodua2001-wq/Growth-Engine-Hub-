import { useState, useEffect } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useLocation, useSearch } from "wouter";
import { useAuth } from "@/contexts/auth-context";
import { motion, AnimatePresence } from "framer-motion";
import {
  Check, Zap, Loader2, Star, X,
  BarChart3, PenTool, Film, Bot, Megaphone, Users, Search,
  CreditCard, ExternalLink, CheckCircle, TrendingUp,
  AlertTriangle,
} from "lucide-react";
import { Link } from "wouter";
import { Logo } from "@/components/ui/logo";
import { SUBSCRIPTION_PLANS, FEATURE_EXPLANATIONS, PLAN_FOOTNOTES, planStatsGrid, formatVideoBreakdown, type FeatureKey, type PlanItem } from "@/lib/subscription-plans";
import { InfoTip } from "@/components/ui/info-tip";

const TRIAL_FEATURES = [
  "1 Project",
  "1 Website Analysis",
  "1 Competitor Discovery (up to 5 competitors) + 1 Competitor Report",
  "2 AI Customer Personas",
  "1 Marketing Strategy",
  "2 Creative Image Studio Images",
  "10 Forge AI Assistant Messages",
  "Manual Content Calendar Planning",
  "Asset Library: view & download generated assets",
  "Preview only: Commercial Video Studio (no blueprints or rendering)",
];

type StatItem = { value: string; label: string; explain?: FeatureKey };
type FeatureGroup = {
  icon: React.ReactNode;
  label: string;
  items: PlanItem[];
  highlight?: boolean;
};
type Plan = {
  slug: string;
  name: string;
  price: number;
  color: string;
  highlight?: string;
  description: string;
  videoSeconds: number;
  stats: StatItem[];
  groups: FeatureGroup[];
};

const ICON_MAP: Record<string, React.ReactNode> = {
  analytics: <BarChart3 className="w-3.5 h-3.5" />,
  seo: <Search className="w-3.5 h-3.5" />,
  content: <PenTool className="w-3.5 h-3.5" />,
  video: <Film className="w-3.5 h-3.5" />,
  performance: <TrendingUp className="w-3.5 h-3.5" />,
  agent: <Bot className="w-3.5 h-3.5" />,
  agency: <Users className="w-3.5 h-3.5" />,
};

const PLANS: Plan[] = SUBSCRIPTION_PLANS.map((p) => ({
  slug: p.slug,
  name: p.name,
  price: p.price,
  color: p.color,
  highlight: p.highlight ? (p.highlightLabel ?? p.name) : undefined,
  description: p.desc,
  videoSeconds: p.videoSeconds,
  stats: planStatsGrid(p),
  groups: p.groups.map((g) => ({
    label: g.label,
    icon: ICON_MAP[g.icon],
    highlight: !!g.isVideo,
    items: g.items,
  })),
}));

type StripePriceMap = Record<string, string>; // plan slug → price ID

function PlanCard({
  plan,
  index,
  priceId,
  loading,
  onCheckout,
  isCurrent = false,
}: {
  plan: Plan;
  index: number;
  priceId?: string;
  loading: boolean;
  onCheckout: (priceId: string, planName: string) => void;
  isCurrent?: boolean;
}) {
  const isHighlighted = !!plan.highlight;

  return (
    <motion.div
      initial={{ opacity: 0, y: 32 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ delay: 0.08 + index * 0.07, type: "spring", damping: 22, stiffness: 260 }}
      className="relative flex flex-col rounded-2xl overflow-hidden"
      style={{
        border: isHighlighted ? `1.5px solid ${plan.color}50` : "1.5px solid rgba(255,255,255,0.07)",
        background: isHighlighted
          ? `linear-gradient(160deg, ${plan.color}0d 0%, #080f1e 40%)`
          : "#080f1e",
        boxShadow: isHighlighted ? `0 0 40px ${plan.color}18` : "none",
      }}
    >
      <div className="h-1 w-full" style={{ background: `linear-gradient(90deg, ${plan.color}, ${plan.color}55)` }} />

      {plan.highlight && (
        <div
          className="absolute top-4 right-4 px-2.5 py-1 rounded-full text-[11px] font-bold"
          style={{ background: `${plan.color}22`, color: plan.color, border: `1px solid ${plan.color}44` }}
        >
          {plan.highlight}
        </div>
      )}

      <div className="flex flex-col flex-1 p-6 gap-5">
        <div>
          <h3 className="text-xl font-bold text-white mb-0.5">{plan.name}</h3>
          <p className="text-white/40 text-xs mb-4">{plan.description}</p>
          <div className="flex items-baseline gap-1.5">
            <span className="text-4xl font-bold text-white">${plan.price}</span>
            <span className="text-white/35 text-sm">/mo</span>
          </div>
          <p className="text-white/25 text-[11px] mt-0.5">Billed monthly · Cancel anytime</p>
        </div>

        <div className="grid grid-cols-2 gap-2">
          {plan.stats.map((stat) => (
            <div
              key={stat.label}
              className="flex flex-col items-center justify-center rounded-xl py-2.5 px-1 text-center overflow-hidden"
              style={{ background: `${plan.color}10`, border: `1px solid ${plan.color}22` }}
            >
              <span className="text-sm font-bold leading-tight break-all" style={{ color: plan.color }}>
                {stat.value}
              </span>
              <span className="text-[9px] text-white/40 leading-tight mt-0.5 break-words inline-flex items-center gap-1">
                {stat.label}
                {stat.explain && <InfoTip explanation={FEATURE_EXPLANATIONS[stat.explain]} color={plan.color} />}
              </span>
            </div>
          ))}
        </div>

        <div className="flex flex-col gap-4 flex-1">
          {plan.groups.map((group) => (
            <div key={group.label}>
              <div
                className="flex items-center gap-1.5 mb-2 pb-1.5"
                style={{ borderBottom: "1px solid rgba(255,255,255,0.05)" }}
              >
                <span style={{ color: group.highlight ? plan.color : "rgba(255,255,255,0.3)" }}>
                  {group.icon}
                </span>
                <span
                  className="text-[10px] font-semibold tracking-wider uppercase"
                  style={{ color: group.highlight ? plan.color : "rgba(255,255,255,0.3)" }}
                >
                  {group.label}
                </span>
              </div>
              <ul className="flex flex-col gap-1.5">
                {group.items.map((item, idx) => {
                  const isSub = item.text.startsWith("↳");
                  const text = isSub ? item.text.slice(1).trim() : item.text;
                  const detail = item.explain === "video_allowance"
                    ? `${formatVideoBreakdown(plan.videoSeconds)} - mix lengths within your monthly allowance.`
                    : undefined;
                  return (
                    <li key={idx} className={`flex items-start gap-2 ${isSub ? "ml-5" : ""}`}>
                      {isSub ? (
                        <span className="shrink-0 mt-0.5 text-xs leading-none" style={{ color: "rgba(255,255,255,0.2)" }}>└</span>
                      ) : (
                        <Check
                          className="w-3.5 h-3.5 shrink-0 mt-0.5"
                          style={{ color: group.highlight ? plan.color : "rgba(255,255,255,0.35)" }}
                        />
                      )}
                      <span className={`leading-relaxed ${isSub ? "text-[11px] text-white/35 italic" : "text-xs text-white/65"}`}>
                        {text}
                        {item.explain && (
                          <InfoTip explanation={FEATURE_EXPLANATIONS[item.explain]} detail={detail} color={group.highlight ? plan.color : "rgba(255,255,255,0.4)"} />
                        )}
                      </span>
                    </li>
                  );
                })}
              </ul>
            </div>
          ))}
        </div>

        <div className="flex flex-col gap-2 pt-1">
          <button
            onClick={() => priceId && onCheckout(priceId, plan.name)}
            disabled={loading || !priceId || isCurrent}
            className="w-full py-3 rounded-xl font-semibold text-sm transition-all flex items-center justify-center gap-2 hover:scale-[1.02] active:scale-[0.99] disabled:opacity-50 disabled:cursor-not-allowed disabled:hover:scale-100"
            style={
              isCurrent
                ? { background: "rgba(255,255,255,0.08)", color: "#ffffff", border: "1.5px solid rgba(255,255,255,0.2)" }
                : isHighlighted
                  ? { background: plan.color, color: "#040B14", boxShadow: `0 4px 24px ${plan.color}44` }
                  : { background: "transparent", color: plan.color, border: `1.5px solid ${plan.color}55` }
            }
          >
            {loading ? (
              <Loader2 className="w-4 h-4 animate-spin" />
            ) : isCurrent ? (
              <>
                <Check className="w-4 h-4" />
                Current plan
              </>
            ) : (
              <>
                <CreditCard className="w-3.5 h-3.5" />
                Get Started
              </>
            )}
          </button>
          {!priceId && (
            <p className="text-center text-[10px] text-white/20">Loading pricing...</p>
          )}
        </div>
      </div>
    </motion.div>
  );
}

type CapacityRow = {
  feature: string;
  label: string;
  unit: string;
  beforeRemaining: number | null;
  afterRemaining: number | null;
};

const usd = (cents: number) => `$${(cents / 100).toFixed(2)}`;
const fmtDate = (ms: number | null | undefined) =>
  ms ? new Date(ms).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" }) : "\u2014";

export default function PlansPage() {
  const [, setLocation] = useLocation();
  const search = useSearch();
  const { user, isLoaded } = useAuth();
  const queryClient = useQueryClient();
  const [startingTrial, setStartingTrial] = useState(false);
  const [priceMap, setPriceMap] = useState<StripePriceMap>({});
  const [checkoutLoading, setCheckoutLoading] = useState<string | null>(null);
  const [portalLoading, setPortalLoading] = useState(false);
  const [userPlan, setUserPlan] = useState<string | null>(null);
  const [subStatus, setSubStatus] = useState<string | null>(null);
  // Server-verified activation: true only once /api/stripe/subscription reports
  // an active paid plan. The ?checkout=success URL param alone never shows success.
  // Explicit verification outcome for a ?checkout=success return. Never an
  // endless spinner: every terminal condition has its own state and message.
  type ActivationState =
    | "idle" | "verifying" | "activated" | "processing"
    | "auth" | "mismatch" | "failed" | "timeout";
  const [activationState, setActivationState] = useState<ActivationState>("idle");
  const [activationAttempt, setActivationAttempt] = useState(0);
  const activationVerified = activationState === "activated";
  // Server-authoritative plan change (upgrade/downgrade on the EXISTING
  // subscription). Shows a transparent proration preview before confirming.
  const [changePreview, setChangePreview] = useState<{
    planName: string;
    priceId: string;
    quotationId: string;
    expiresAt: string | null;
    direction: "upgrade" | "downgrade";
    currentPlan: string | null;
    targetPlan: string;
    unusedCreditCents: number;
    additionalChargeCents: number;
    netProrationCents: number;
    dueTodayCents: number;
    nextInvoiceTotalCents: number;
    newRecurringCents: number;
    currentRecurringCents: number;
    prorationDate: number;
    currency: string;
    remainingDays: number;
    remainingFraction: number;
    periodEnd: number | null;
    effectiveAt: string | null;
    capacity: CapacityRow[];
  } | null>(null);
  const [changeConfirming, setChangeConfirming] = useState(false);
  const [changePending, setChangePending] = useState<string | null>(null);
  const [pendingPayment, setPendingPayment] = useState<{
    targetPlan: string;
    hostedInvoiceUrl: string | null;
    operationId: string | null;
    message: string;
  } | null>(null);
  const [planChangeMsg, setPlanChangeMsg] = useState<string | null>(null);

  const checkoutParams = new URLSearchParams(search);
  const checkoutStatus = checkoutParams.get("checkout");
  const checkoutSessionId = checkoutParams.get("session_id");

  useEffect(() => {
    if (!isLoaded) return;
    if (!user) { setLocation("/sign-in"); return; }
    fetch("/api/auth/provision", { method: "POST" }).catch(() => {});
  }, [isLoaded, user]);

  // Load Stripe products to get price IDs
  useEffect(() => {
    fetch("/api/stripe/products")
      .then((r) => r.json())
      .then((data: { products?: Array<{ plan: string; prices: Array<{ id: string }> }> }) => {
        const map: StripePriceMap = {};
        for (const product of data.products ?? []) {
          if (product.plan && product.prices[0]?.id) {
            map[product.plan] = product.prices[0].id;
          }
        }
        setPriceMap(map);
      })
      .catch(() => {});
  }, []);

  // Load the current subscription from the server on EVERY visit to /plans,
  // completely independently of any Checkout return state. Ordinary navigation
  // must always show the account's real plan, status and management options.
  useEffect(() => {
    if (!isLoaded || !user) return;
    let cancelled = false;
    fetch("/api/stripe/subscription")
      .then((r) => (r.ok ? r.json() : null))
      .then((data: { plan?: string; status?: string | null } | null) => {
        if (cancelled || !data) return;
        setUserPlan(data.plan ?? null);
        setSubStatus(data.status ?? null);
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [isLoaded, user]);

  // Load current user subscription from the server (source of truth).
  // When returning from Stripe Checkout (?checkout=success) we do NOT trust the
  // URL: poll the server until an active paid subscription is confirmed, then
  // invalidate cached subscription/project/wallet/entitlement queries so the
  // whole app reflects the new plan immediately.
  useEffect(() => {
    if (!isLoaded || !user) return;
    if (checkoutStatus !== "success") { setActivationState("idle"); return; }
    if (!checkoutSessionId) { setActivationState("failed"); return; }
    let cancelled = false;
    let attempts = 0;
    let failures = 0;
    setActivationState("verifying");

    const load = async (): Promise<void> => {
      try {
        const r = await fetch("/api/stripe/subscription");
        if (r.ok) {
          const data = (await r.json()) as { plan?: string; status?: string | null };
          if (!cancelled) { setUserPlan(data.plan ?? null); setSubStatus(data.status ?? null); }
        }
        const vr = await fetch(
          `/api/stripe/checkout/subscription/verify?session_id=${encodeURIComponent(checkoutSessionId)}`,
        );
        if (cancelled) return;
        // Authentication required: the session expired while confirming.
        if (vr.status === 401) { setActivationState("auth"); return; }
        // Ownership failures: this Checkout belongs to a different account.
        if (vr.status === 403) { setActivationState("mismatch"); return; }
        const v = (await vr.json().catch(() => ({}))) as {
          verified?: boolean; error?: string; pendingConfirmation?: boolean;
        };
        if (vr.status === 409 && /another account|does not match the account/i.test(v.error ?? "")) {
          setActivationState("mismatch"); return;
        }
        if (vr.ok && v.verified) {
          setActivationState("activated");
          await queryClient.invalidateQueries();
          return;
        }
        if (vr.status === 400 || (vr.status === 409 && !v.pendingConfirmation)) {
          setActivationState("failed"); return;
        }
        // Still settling server-side (e.g. awaiting webhook redelivery).
        if (!cancelled) setActivationState("processing");
      } catch {
        failures += 1;
        if (!cancelled && failures >= 3 && attempts >= 20) { setActivationState("failed"); return; }
      }
      if (!cancelled) {
        if (attempts < 20) {
          attempts += 1;
          window.setTimeout(() => { void load(); }, 1500);
        } else {
          // Polling budget exhausted: stop spinning and explain the safe path.
          setActivationState((cur) => (cur === "activated" || cur === "mismatch" || cur === "auth" || cur === "failed" ? cur : "timeout"));
        }
      }
    };

    void load();
    return () => { cancelled = true; };
  }, [isLoaded, user, checkoutStatus, checkoutSessionId, queryClient, activationAttempt]);

  async function handleStartTrial() {
    setStartingTrial(true);
    try {
      await fetch("/api/auth/provision", { method: "POST" });
      await fetch("/api/auth/start-trial", { method: "POST" });
    } catch { /* continue */ }
    setStartingTrial(false);
    setLocation("/onboarding");
  }

  async function handleCheckout(priceId: string, planName: string) {
    setCheckoutLoading(planName);
    setPlanChangeMsg(null);
    try {
      const res = await fetch("/api/stripe/checkout", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ priceId }),
      });
      const data = (await res.json()) as {
        action?: string;
        url?: string;
        error?: string;
        plan?: string;
        currentPlan?: string | null;
        targetPlan?: string;
        direction?: string;
        quotationId?: string;
        quotationExpiresAt?: string | null;
        effectiveAt?: string | null;
        capacity?: CapacityRow[];
        preview?: {
          unusedCreditCents: number;
          additionalChargeCents: number;
          netProrationCents: number;
          dueTodayCents?: number;
          nextInvoiceTotalCents: number;
          newRecurringCents: number;
          currentRecurringCents?: number;
          prorationDate: number;
          currency: string;
          remainingDays?: number;
          remainingFraction?: number;
          periodEnd?: number | null;
        };
      };
      if (data.action === "change_plan" && data.preview) {
        // Existing live subscription: NEVER a second subscription. Show the
        // server-computed proration preview and require explicit confirmation.
        setChangePreview({
          planName,
          priceId,
          quotationId: data.quotationId ?? "",
          expiresAt: (data.quotationExpiresAt as string | null) ?? null,
          direction: (data.direction as "upgrade" | "downgrade") ?? "upgrade",
          currentPlan: data.currentPlan ?? null,
          targetPlan: data.targetPlan ?? planName,
          unusedCreditCents: data.preview.unusedCreditCents,
          additionalChargeCents: data.preview.additionalChargeCents,
          netProrationCents: data.preview.netProrationCents,
          dueTodayCents: data.preview.dueTodayCents ?? data.preview.netProrationCents,
          nextInvoiceTotalCents: data.preview.nextInvoiceTotalCents,
          newRecurringCents: data.preview.newRecurringCents,
          currentRecurringCents: data.preview.currentRecurringCents ?? 0,
          prorationDate: data.preview.prorationDate,
          currency: data.preview.currency ?? "usd",
          remainingDays: data.preview.remainingDays ?? 0,
          remainingFraction: data.preview.remainingFraction ?? 0,
          periodEnd: data.preview.periodEnd ?? null,
          effectiveAt: (data.effectiveAt as string | null) ?? null,
          capacity: (data.capacity ?? []) as CapacityRow[],
        });
      } else if (data.action === "already_subscribed") {
        setPlanChangeMsg(`You're already on the ${data.plan ?? planName} plan.`);
        await queryClient.invalidateQueries();
      } else if (data.url) {
        window.location.href = data.url;
      } else {
        alert(data.error ?? "Failed to start checkout. Please try again.");
      }
    } catch {
      alert("Network error. Please try again.");
    }
    setCheckoutLoading(null);
  }

  async function confirmPlanChange() {
    if (!changePreview || changeConfirming) return;
    setChangeConfirming(true);
    setChangePending(null);
    try {
      const res = await fetch("/api/stripe/subscription/change", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        // Confirmation references the SERVER-GENERATED quotation only: the
        // client never supplies an amount, a proration timestamp or a plan.
        body: JSON.stringify({ quotationId: changePreview.quotationId }),
      });
      const data = (await res.json()) as {
        ok?: boolean;
        plan?: string;
        targetPlan?: string;
        error?: string;
        code?: string;
        message?: string;
        pending?: boolean;
        requiresAction?: boolean;
        scheduled?: boolean;
        hostedInvoiceUrl?: string | null;
        operationId?: string | null;
        effectiveAt?: string | null;
        dueTodayCents?: number;
        preview?: { dueTodayCents?: number; prorationDate?: number };
        allowanceSummary?: unknown;
      };

      if (data.code === "preview_changed" && data.preview) {
        // The amount moved (time passed) - show the fresh authoritative figures.
        setChangePreview({
          ...changePreview,
          dueTodayCents: data.preview.dueTodayCents ?? changePreview.dueTodayCents,
          prorationDate: data.preview.prorationDate ?? changePreview.prorationDate,
        });
        setChangePending("The upgrade amount has been refreshed. Please confirm the updated total.");
      } else if (data.ok) {
        if (data.scheduled) {
          const when = data.effectiveAt ? fmtDate(new Date(data.effectiveAt).getTime()) : "the end of your billing period";
          setPlanChangeMsg(
            `Your plan change to ${data.targetPlan ?? changePreview.targetPlan} is scheduled for ${when}. You keep ${changePreview.currentPlan ?? "your current"} access until then.`,
          );
        } else {
          setPlanChangeMsg(
            `Your subscription is now on the ${data.plan ?? changePreview.targetPlan} plan. ${usd(data.dueTodayCents ?? changePreview.dueTodayCents)} was charged today and your new features are active now.`,
          );
        }
        setChangePreview(null);
        // Server already reconciled entitlement - refresh every cached query so
        // every screen (Studio, white-label, wallet, usage) agrees immediately.
        await queryClient.invalidateQueries();
      } else if (data.code === "payment_required" || data.pending) {
        setChangePreview(null);
        setPendingPayment({
          targetPlan: changePreview.targetPlan,
          hostedInvoiceUrl: (data.hostedInvoiceUrl as string | null) ?? null,
          operationId: (data.operationId as string | null) ?? null,
          message:
            data.message ??
            "Your bank needs to confirm this payment. Complete it on the secure Stripe page and your new features unlock automatically.",
        });
        // Bounded polling ONLY: a payment that needs customer action is never
        // polled indefinitely. The customer is given a hosted Stripe link, and
        // the webhook/worker applies the adjustment even if they close the tab.
        let attempts = 0;
        const poll = async () => {
          attempts += 1;
          try {
            const rec = (await fetch("/api/stripe/reconciliation").then((r) => r.json())) as {
              unresolved?: Array<{ operationId?: string }>;
            };
            const stillOpen = (rec.unresolved ?? []).some(
              (r) => r.operationId && r.operationId === (data.operationId ?? r.operationId),
            );
            if (!stillOpen) {
              setPlanChangeMsg(`Payment confirmed - your ${changePreview.targetPlan} features are now active.`);
              setPendingPayment(null);
              await queryClient.invalidateQueries();
              return;
            }
          } catch { /* keep polling within the bound */ }
          if (attempts < 10) window.setTimeout(() => { void poll(); }, 4000);
        };
        window.setTimeout(() => { void poll(); }, 4000);
      } else {
        setChangePending(data.error ?? "Could not change plan. Please try again.");
        if (data.code === "payment_failed") {
          // Existing plan preserved - refresh so the UI reflects reality.
          await queryClient.invalidateQueries();
        }
      }
    } catch {
      setChangePending("Network error. Please try again - you have not been charged.");
    }
    setChangeConfirming(false);
  }

  async function handleManageSubscription() {
    setPortalLoading(true);
    try {
      const res = await fetch("/api/stripe/portal", { method: "POST" });
      const data = (await res.json()) as { url?: string; error?: string };
      if (data.url) window.location.href = data.url;
      else alert(data.error ?? "Could not open billing portal.");
    } catch {
      alert("Network error. Please try again.");
    }
    setPortalLoading(false);
  }

  const isPaidUser = !!userPlan && userPlan !== "trial" && subStatus !== "cancelled";

  return (
    <div className="min-h-screen flex flex-col overflow-x-hidden" style={{ background: "#040B14" }}>
      {/* Header */}
      <header className="flex items-center justify-between px-4 sm:px-8 py-5 border-b border-white/5">
        <Link href="/" className="flex items-center gap-2 shrink-0">
          <Logo size={44} />
          <span className="text-lg font-bold text-white">GrowthForge</span>
        </Link>
        <div className="flex items-center gap-2 sm:gap-3 min-w-0">
          {isPaidUser && (
            <button
              onClick={handleManageSubscription}
              disabled={portalLoading}
              className="flex items-center gap-2 px-3 py-2 rounded-lg border border-white/10 text-white/60 hover:text-white hover:border-white/20 text-sm transition-colors shrink-0"
            >
              {portalLoading ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <ExternalLink className="w-3.5 h-3.5" />
              )}
              <span className="hidden sm:inline">Manage Subscription</span>
            </button>
          )}
          <div className="flex items-center gap-1.5 text-sm text-white/50">
            <div className="w-5 h-5 rounded-full bg-[#00E676]/20 flex items-center justify-center shrink-0">
              <Check className="w-3 h-3 text-[#00E676]" />
            </div>
            <span className="hidden sm:inline">Account created</span>
            <div className="w-3 sm:w-4 h-px bg-white/20 mx-0.5 sm:mx-1 shrink-0" />
            <div className="w-5 h-5 rounded-full bg-[#00E676] flex items-center justify-center shrink-0">
              <span className="text-[10px] font-bold text-black">2</span>
            </div>
            <span className="text-white text-xs sm:text-sm">Choose plan</span>
            <div className="w-3 sm:w-4 h-px bg-white/20 mx-0.5 sm:mx-1 shrink-0" />
            <div className="w-5 h-5 rounded-full border border-white/20 flex items-center justify-center shrink-0">
              <span className="text-[10px] text-white/40">3</span>
            </div>
            <span className="hidden sm:inline text-white/40">Set up workspace</span>
          </div>
        </div>
      </header>

      <main className="flex-1 flex flex-col items-center py-14 px-4">
        {/* Checkout status banners */}
        <AnimatePresence>
          {checkoutStatus === "success" && activationVerified && (
            <motion.div
              initial={{ opacity: 0, y: -16 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -16 }}
              className="w-full max-w-[1600px] w-[min(95vw,1600px)] mb-6 flex items-center gap-3 px-5 py-4 rounded-2xl border border-[#00E676]/30 bg-[#00E676]/10"
            >
              <CheckCircle className="w-5 h-5 text-[#00E676] shrink-0" />
              <div>
                <p className="text-[#00E676] font-semibold text-sm">Subscription activated!</p>
                <p className="text-white/50 text-xs mt-0.5">
                  Welcome to GrowthForge. Your plan is now active -{" "}
                  <Link href="/dashboard" className="underline hover:text-white">
                    go to your dashboard
                  </Link>
                  .
                </p>
              </div>
            </motion.div>
          )}
          {checkoutStatus === "success" && (activationState === "verifying" || activationState === "processing") && (
            <motion.div
              initial={{ opacity: 0, y: -16 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -16 }}
              className="w-full max-w-[1600px] w-[min(95vw,1600px)] mb-6 flex items-center gap-3 px-5 py-4 rounded-2xl border border-white/10 bg-white/5"
              role="status"
            >
              <Loader2 className="w-5 h-5 text-white/50 shrink-0 animate-spin" />
              <div>
                <p className="text-white/70 font-semibold text-sm">
                  {activationState === "processing" ? "Payment received — activating your plan..." : "Confirming your subscription..."}
                </p>
                <p className="text-white/40 text-xs mt-0.5">
                  We're verifying your payment with Stripe. Please do not pay again — this usually takes a few seconds.
                </p>
              </div>
            </motion.div>
          )}
          {checkoutStatus === "success" && activationState === "timeout" && (
            <motion.div
              initial={{ opacity: 0, y: -16 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -16 }}
              className="w-full max-w-[1600px] w-[min(95vw,1600px)] mb-6 flex items-center gap-3 px-5 py-4 rounded-2xl border border-amber-400/30 bg-amber-400/10"
              role="alert"
            >
              <AlertTriangle className="w-5 h-5 text-amber-300 shrink-0" />
              <div>
                <p className="text-amber-200 font-semibold text-sm">Still confirming your payment</p>
                <p className="text-white/60 text-xs mt-0.5">
                  Your payment is being reconciled with Stripe — please do not pay again. Your plan will activate automatically once confirmed.
                </p>
                <button type="button" className="text-white/80 underline text-xs mt-1"
                  onClick={() => setActivationAttempt((n) => n + 1)}>
                  Check status again
                </button>
              </div>
            </motion.div>
          )}
          {checkoutStatus === "success" && activationState === "auth" && (
            <motion.div
              initial={{ opacity: 0, y: -16 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -16 }}
              className="w-full max-w-[1600px] w-[min(95vw,1600px)] mb-6 flex items-center gap-3 px-5 py-4 rounded-2xl border border-white/10 bg-white/5"
              role="alert"
            >
              <AlertTriangle className="w-5 h-5 text-white/60 shrink-0" />
              <div>
                <p className="text-white/80 font-semibold text-sm">Sign in to confirm your plan</p>
                <p className="text-white/50 text-xs mt-0.5">
                  Your session expired. Sign in with the account you paid with — please do not pay again.
                  {" "}<Link href="/sign-in" className="underline hover:text-white">Sign in</Link>
                </p>
              </div>
            </motion.div>
          )}
          {checkoutStatus === "success" && activationState === "mismatch" && (
            <motion.div
              initial={{ opacity: 0, y: -16 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -16 }}
              className="w-full max-w-[1600px] w-[min(95vw,1600px)] mb-6 flex items-center gap-3 px-5 py-4 rounded-2xl border border-amber-400/30 bg-amber-400/10"
              role="alert"
            >
              <AlertTriangle className="w-5 h-5 text-amber-300 shrink-0" />
              <div>
                <p className="text-amber-200 font-semibold text-sm">This purchase belongs to a different account</p>
                <p className="text-white/60 text-xs mt-0.5">
                  No changes were made to the account you are signed in as. Sign in with the account you paid with — please do not pay again.
                </p>
              </div>
            </motion.div>
          )}
          {checkoutStatus === "success" && activationState === "failed" && (
            <motion.div
              initial={{ opacity: 0, y: -16 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -16 }}
              className="w-full max-w-[1600px] w-[min(95vw,1600px)] mb-6 flex items-center gap-3 px-5 py-4 rounded-2xl border border-red-400/30 bg-red-400/10"
              role="alert"
            >
              <AlertTriangle className="w-5 h-5 text-red-300 shrink-0" />
              <div>
                <p className="text-red-200 font-semibold text-sm">We could not verify this checkout</p>
                <p className="text-white/60 text-xs mt-0.5">
                  No plan change was applied here. If you were charged, your payment is being reconciled — please do not pay again.
                  {" "}<Link href="/plans" className="underline hover:text-white">Reload plans</Link>
                </p>
              </div>
            </motion.div>
          )}
          {checkoutStatus === "cancelled" && (
            <motion.div
              initial={{ opacity: 0, y: -16 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -16 }}
              className="w-full max-w-[1600px] w-[min(95vw,1600px)] mb-6 flex items-center gap-3 px-5 py-4 rounded-2xl border border-white/10 bg-white/5"
            >
              <X className="w-5 h-5 text-white/40 shrink-0" />
              <p className="text-white/50 text-sm">Checkout cancelled - you can try again anytime.</p>
            </motion.div>
          )}
        </AnimatePresence>

        {pendingPayment && (
          <div className="w-full max-w-[1600px] w-[min(95vw,1600px)] mb-6 flex flex-col gap-3 px-5 py-4 rounded-2xl border border-amber-400/30 bg-amber-500/10">
            <p className="text-amber-200 text-sm font-semibold">Confirm your payment to unlock {pendingPayment.targetPlan}</p>
            <p className="text-white/60 text-xs">{pendingPayment.message}</p>
            <div className="flex gap-2">
              {pendingPayment.hostedInvoiceUrl && (
                <a
                  href={pendingPayment.hostedInvoiceUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="px-4 py-2 rounded-xl text-xs font-bold text-[#040B14] bg-[#00E676] hover:scale-[1.02]"
                >
                  Complete payment on Stripe
                </a>
              )}
              <button
                onClick={() => { setPendingPayment(null); void queryClient.invalidateQueries(); }}
                className="px-4 py-2 rounded-xl text-xs font-semibold text-white/70 border border-white/15 hover:bg-white/5"
              >
                I've completed it
              </button>
            </div>
          </div>
        )}

        {planChangeMsg && (
          <div className="w-full max-w-[1600px] w-[min(95vw,1600px)] mb-6 flex items-center gap-3 px-5 py-4 rounded-2xl border border-[#00E676]/30 bg-[#00E676]/10">
            <CheckCircle className="w-5 h-5 text-[#00E676] shrink-0" />
            <p className="text-[#00E676] text-sm">{planChangeMsg}</p>
          </div>
        )}

        {/* Proration confirmation before an in-place plan change */}
        {changePreview && (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 overflow-y-auto">
            <div className="w-full max-w-lg rounded-2xl border border-white/10 bg-[#0B1220] p-6 my-8">
              <h2 className="text-xl font-black text-white mb-1">
                {changePreview.direction === "downgrade"
                  ? `Switch to ${changePreview.planName}`
                  : `Upgrade to ${changePreview.planName}`}
              </h2>
              <p className="text-white/50 text-xs mb-4">
                {changePreview.direction === "downgrade"
                  ? "Your downgrade takes effect at the end of your current paid billing period. You keep your current plan until then."
                  : "Unlock advanced marketing tools, increased production capacity and white-label reporting."}
              </p>

              {changePreview.direction === "upgrade" ? (
                <>
                  <p className="text-[10px] font-bold uppercase tracking-widest text-white/35 mb-2">
                    Subscription adjustment
                  </p>
                  <dl className="space-y-2 text-sm">
                    <div className="flex justify-between"><dt className="text-white/50">Current plan</dt><dd className="text-white capitalize">{changePreview.currentPlan ?? "\u2014"}</dd></div>
                    <div className="flex justify-between"><dt className="text-white/50">New plan</dt><dd className="text-white capitalize">{changePreview.targetPlan}</dd></div>
                    <div className="flex justify-between"><dt className="text-white/50">New monthly price</dt><dd className="text-white">{usd(changePreview.newRecurringCents)}</dd></div>
                    <div className="flex justify-between"><dt className="text-white/50">Remaining billing period</dt><dd className="text-white">{changePreview.remainingDays} day{changePreview.remainingDays === 1 ? "" : "s"}</dd></div>
                    <div className="flex justify-between"><dt className="text-white/50">Unused {changePreview.currentPlan ?? "current plan"} credit</dt><dd className="text-[#00E676]">-{usd(changePreview.unusedCreditCents)}</dd></div>
                    <div className="flex justify-between"><dt className="text-white/50">{changePreview.targetPlan} for remaining period</dt><dd className="text-white">{usd(changePreview.additionalChargeCents)}</dd></div>
                    <div className="flex justify-between border-t border-white/10 pt-2"><dt className="text-white font-bold">Due today</dt><dd className="text-[#00E676] font-black">{usd(changePreview.dueTodayCents)}</dd></div>
                    <div className="flex justify-between"><dt className="text-white/50">Next renewal</dt><dd className="text-white">{fmtDate(changePreview.periodEnd ? changePreview.periodEnd * 1000 : null)}</dd></div>
                    <div className="flex justify-between"><dt className="text-white/50">Regular monthly price from renewal</dt><dd className="text-white">{usd(changePreview.nextInvoiceTotalCents)}</dd></div>
                  </dl>
                </>
              ) : (
                <dl className="space-y-2 text-sm">
                  <div className="flex justify-between"><dt className="text-white/50">Current plan</dt><dd className="text-white capitalize">{changePreview.currentPlan ?? "\u2014"}</dd></div>
                  <div className="flex justify-between"><dt className="text-white/50">New plan</dt><dd className="text-white capitalize">{changePreview.targetPlan}</dd></div>
                  <div className="flex justify-between"><dt className="text-white/50">Effective date</dt><dd className="text-white">{fmtDate(changePreview.periodEnd ? changePreview.periodEnd * 1000 : null)}</dd></div>
                  <div className="flex justify-between"><dt className="text-white/50">New monthly price from then</dt><dd className="text-white">{usd(changePreview.newRecurringCents)}</dd></div>
                  <div className="flex justify-between border-t border-white/10 pt-2"><dt className="text-white font-bold">Due today</dt><dd className="text-[#00E676] font-black">$0.00</dd></div>
                </dl>
              )}

              {changePreview.direction === "upgrade" && changePreview.capacity.length > 0 && (
                <div className="mt-5">
                  <p className="text-[10px] font-bold uppercase tracking-widest text-white/35 mb-2">
                    Your updated production capacity
                  </p>
                  <table className="w-full text-sm">
                    <thead>
                      <tr className="text-[11px] text-white/40">
                        <th className="text-left font-medium pb-1">Feature</th>
                        <th className="text-right font-medium pb-1">Available now</th>
                        <th className="text-right font-medium pb-1">After upgrade</th>
                      </tr>
                    </thead>
                    <tbody>
                      {changePreview.capacity.map((row) => (
                        <tr key={row.feature} className="border-t border-white/5">
                          <td className="py-1.5 text-white/60">{row.label}</td>
                          <td className="py-1.5 text-right text-white/50">
                            {row.beforeRemaining === null ? "Unlimited" : row.beforeRemaining.toLocaleString()}
                          </td>
                          <td className="py-1.5 text-right text-[#00E676] font-semibold">
                            {row.afterRemaining === null ? "Unlimited" : row.afterRemaining.toLocaleString()}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}

              <p className="text-white/40 text-[11px] mt-4 leading-relaxed">
                {changePreview.direction === "downgrade"
                  ? "Your current plan and allowances stay in place until the effective date. No refund is issued for the current period. Purchased video time and blueprints are never affected."
                  : "Your new features unlock as soon as payment is confirmed. Your remaining monthly allowances increase based on the time left in your billing period. Your purchased credits are protected, and your full new monthly allowances begin at your next successful renewal."}
              </p>

              {changePending && (
                <p className="mt-3 text-xs text-amber-300/90 rounded-lg border border-amber-400/25 bg-amber-500/10 px-3 py-2">
                  {changePending}
                </p>
              )}

              <div className="flex gap-2 mt-5">
                <button
                  onClick={() => { setChangePreview(null); setChangePending(null); }}
                  disabled={changeConfirming}
                  className="flex-1 py-2.5 rounded-xl text-sm font-semibold text-white/70 border border-white/15 hover:bg-white/5 disabled:opacity-50"
                >
                  Cancel
                </button>
                <button
                  onClick={confirmPlanChange}
                  disabled={changeConfirming}
                  className="flex-1 py-2.5 rounded-xl text-sm font-bold text-[#040B14] bg-[#00E676] hover:scale-[1.02] disabled:opacity-50 flex items-center justify-center gap-2"
                >
                  {changeConfirming ? (
                    <Loader2 className="w-4 h-4 animate-spin" />
                  ) : changePreview.direction === "downgrade" ? (
                    "Schedule Downgrade"
                  ) : (
                    `Confirm Upgrade \u2014 ${usd(changePreview.dueTodayCents)}`
                  )}
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Page heading */}
        <motion.div initial={{ opacity: 0, y: 20 }} animate={{ opacity: 1, y: 0 }} className="text-center mb-10">
          <div className="inline-flex items-center gap-2 px-3 py-1.5 rounded-full border border-[#00E676]/30 bg-[#00E676]/10 text-[#00E676] text-xs font-semibold mb-4">
            <Zap className="w-3 h-3" /> 7-day free trial · No credit card required
          </div>
          <h1 className="text-4xl font-bold text-white mb-3">
            Start growing with <span className="text-[#00E676]">AI</span>
          </h1>
          <p className="text-white/50 text-lg">Try free for 7 days, then upgrade to keep going.</p>
        </motion.div>

        {/* Free Trial Hero Card (never shown to an existing paid customer) */}
        {!isPaidUser && (
        <motion.div
          initial={{ opacity: 0, y: 24 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ delay: 0.05 }}
          className="w-full max-w-[1600px] w-[min(95vw,1600px)] mb-8"
        >
          <div
            className="relative rounded-2xl p-6 flex flex-col md:flex-row items-start md:items-center gap-6"
            style={{
              background: "linear-gradient(135deg, #00E67608 0%, #040B14 60%)",
              border: "1.5px solid rgba(0,230,118,0.18)",
            }}
          >
            <div
              className="w-14 h-14 rounded-2xl flex items-center justify-center shrink-0"
              style={{ background: "#00E67615", border: "1px solid #00E67630" }}
            >
              <Star className="w-7 h-7 text-[#00E676]" />
            </div>
            <div className="flex-1">
              <div className="flex items-center gap-2 mb-1">
                <h2 className="text-xl font-bold text-white">Free Trial</h2>
                <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-[#00E676]/15 text-[#00E676] border border-[#00E676]/30">
                  7 days
                </span>
              </div>
              <p className="text-white/50 text-sm mb-3">
                No credit card required. Explore the full platform with trial limits.
              </p>
              <ul className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-5 gap-x-4 gap-y-1">
                {TRIAL_FEATURES.map((f) => (
                  <li key={f} className="flex items-center gap-1.5 text-xs text-white/55">
                    <Check className="w-3 h-3 text-[#00E676] shrink-0" />
                    {f}
                  </li>
                ))}
              </ul>
            </div>
            <div className="shrink-0">
              <button
                onClick={handleStartTrial}
                disabled={startingTrial}
                className="flex items-center gap-2 px-6 py-3 rounded-xl bg-[#00E676] text-black font-bold text-sm hover:bg-[#14F195] transition-all disabled:opacity-60"
              >
                {startingTrial ? <Loader2 className="w-4 h-4 animate-spin" /> : <Zap className="w-4 h-4" />}
                Start Free Trial
              </button>
            </div>
          </div>
        </motion.div>
        )}

        {/* Plan cards */}
        <div className="w-full max-w-[1600px] w-[min(95vw,1600px)] grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-5">
          {PLANS.map((plan, index) => (
            <PlanCard
              key={plan.slug}
              plan={plan}
              index={index}
              priceId={priceMap[plan.slug]}
              loading={checkoutLoading === plan.name}
              onCheckout={handleCheckout}
              isCurrent={isPaidUser && userPlan === plan.slug}
            />
          ))}
        </div>

        {/* Footer note */}
        <motion.p
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          transition={{ delay: 0.5 }}
          className="text-white/25 text-xs mt-10 text-center"
        >
          Features marked "Coming Soon" launch after general availability.{" "}
          All plans billed monthly. Cancel anytime from your billing portal. By subscribing you agree to our{" "}
          <Link href="/terms" className="underline hover:text-white/50">
            Terms of Service
          </Link>{" "}
          and{" "}
          <Link href="/refund-policy" className="underline hover:text-white/50">
            Refund Policy
          </Link>
          .
          <span className="block mt-4 max-w-4xl mx-auto text-left">
            {PLAN_FOOTNOTES.map((note) => (
              <span key={note} className="flex items-start gap-1.5 text-white/25 text-[11px] leading-relaxed">
                <span className="shrink-0">•</span>
                <span>{note}</span>
              </span>
            ))}
          </span>
        </motion.p>
      </main>
    </div>
  );
}
