import { useCallback, useEffect, useMemo, useState } from "react";
import { Link, useSearch } from "wouter";
import { Loader2, Save, RotateCcw, Upload, Trash2, Check, Crown, Palette, ArrowLeft } from "lucide-react";
import {
  getAccountBranding,
  saveAccountBranding,
  resetAccountBranding,
  uploadAccountLogo,
  logoDisplayUrl,
  type AccountBrandingPayload,
} from "@/lib/brandingApi";
import { useCurrentUser } from "@/hooks/use-current-user";

const EMPTY: AccountBrandingPayload = {
  companyName: null,
  logoUrl: null,
  primaryColor: null,
  secondaryColor: null,
  website: null,
  email: null,
  phone: null,
  footer: null,
};

function Field({
  label,
  value,
  onChange,
  placeholder,
  type = "text",
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
  type?: string;
}) {
  return (
    <label className="flex flex-col gap-1.5">
      <span className="text-xs font-semibold text-white/60">{label}</span>
      <input
        type={type}
        value={value}
        placeholder={placeholder}
        onChange={(e) => onChange(e.target.value)}
        className="h-10 rounded-xl border border-border bg-white/[0.04] px-3 text-sm text-white placeholder:text-white/25 outline-none focus:border-[#00E676]/60 focus:ring-1 focus:ring-[#00E676]/30"
      />
    </label>
  );
}

export default function AccountBrandingPage() {
  // NOTE: wouter's useLocation() returns pathname only (no query string) in v3,
  // so read the query via useSearch() to recover the originating page.
  const search = useSearch();
  const backHref = useMemo(() => {
    const from = new URLSearchParams(search).get("from");
    return from && from.startsWith("/") ? from : "/dashboard";
  }, [search]);
  const backLabel = backHref.includes("/strategy") ? "Back to Marketing Strategy" : "Back to Dashboard";
  const { data: currentUser, isLoading: loadingUser } = useCurrentUser();
  const [branding, setBranding] = useState<AccountBrandingPayload>(EMPTY);
  const [eligible, setEligible] = useState(false);
  const [plan, setPlan] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    getAccountBranding()
      .then((res) => {
        setBranding(res.branding ?? EMPTY);
        setEligible(res.eligible);
        setPlan(res.plan);
      })
      .catch((e) => setError(e instanceof Error ? e.message : String(e)))
      .finally(() => setLoading(false));
  }, []);

  const patch = useCallback((key: keyof AccountBrandingPayload, value: string | null) => {
    setBranding((b) => ({ ...b, [key]: value }));
    setSaved(false);
  }, []);

  const persist = async () => {
    setSaving(true);
    setError(null);
    setSaved(false);
    try {
      const res = await saveAccountBranding(branding);
      setBranding(res.branding ?? EMPTY);
      setSaved(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  const reset = async () => {
    setSaving(true);
    setError(null);
    try {
      const res = await resetAccountBranding();
      setBranding(res.branding ?? EMPTY);
      setSaved(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  const onLogoChange = async (file: File | null) => {
    if (!file) {
      patch("logoUrl", null);
      return;
    }
    setUploading(true);
    setError(null);
    try {
      const logoUrl = await uploadAccountLogo(file);
      patch("logoUrl", logoUrl);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setUploading(false);
    }
  };

  const preview = useMemo(() => {
    const company = branding.companyName?.trim() || "Your Company";
    const primary = branding.primaryColor || "#00E676";
    const secondary = branding.secondaryColor || "#00D4FF";
    const contact = [branding.website, branding.email, branding.phone].filter(Boolean).join(" · ");
    return { company, primary, secondary, contact };
  }, [branding]);

  if (loading || loadingUser) {
    return (
      <div className="flex items-center justify-center py-32">
        <Loader2 className="h-8 w-8 animate-spin text-primary" />
      </div>
    );
  }

  if (!eligible) {
    return (
      <div className="max-w-xl mx-auto px-6 py-16">
        <Link
          href={backHref}
          className="inline-flex items-center gap-1.5 text-sm text-white/60 hover:text-white transition-colors mb-6"
        >
          <ArrowLeft className="h-4 w-4" /> {backLabel}
        </Link>
        <div className="rounded-2xl border border-border bg-white/[0.03] p-8 text-center">
          <Crown className="h-10 w-10 text-[#00E676] mx-auto mb-4" />
          <h1 className="text-2xl font-black mb-2">My Branding</h1>
          <p className="text-muted-foreground mb-6">
            White-label report branding is a Growth and Agency benefit. Upgrade your plan to brand every exported report
            with your own logo, colours and contact details.
          </p>
          <Link href="/plans" className="inline-flex items-center gap-2 bg-primary text-primary-foreground font-bold px-5 py-2.5 rounded-xl">
            <Crown className="h-4 w-4" /> Upgrade to Growth
          </Link>
        </div>
      </div>
    );
  }

  return (
    <div className="max-w-3xl mx-auto px-4 sm:px-6 py-10">
      <Link
        href={backHref}
        className="inline-flex items-center gap-1.5 text-sm text-white/60 hover:text-white transition-colors mb-6"
      >
        <ArrowLeft className="h-4 w-4" /> {backLabel}
      </Link>
      <div className="flex items-start justify-between gap-4 mb-8">
        <div>
          <h1 className="text-3xl font-black tracking-tight">My Branding</h1>
          <p className="text-muted-foreground mt-1">
            Your agency/company identity is applied automatically to every eligible project report.
          </p>
        </div>
      </div>

      {error && (
        <div className="mb-5 rounded-xl border border-red-500/30 bg-red-500/10 px-4 py-3 text-sm text-red-300">{error}</div>
      )}
      {saved && (
        <div className="mb-5 rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-4 py-3 text-sm text-emerald-300 flex items-center gap-2">
          <Check className="h-4 w-4" /> Branding saved.
        </div>
      )}

      <div className="grid gap-6">
        {/* Live preview */}
        <div className="rounded-2xl border border-border overflow-hidden">
          <div className="px-5 py-3 border-b border-border bg-white/[0.03] flex items-center gap-2">
            <Palette className="h-4 w-4 text-[#00E676]" />
            <span className="text-xs font-bold text-white/70 uppercase tracking-widest">Live preview</span>
          </div>
          <div className="p-5" style={{ background: "rgba(4,11,20,1)" }}>
            <div className="flex items-center gap-3 mb-3">
              {branding.logoUrl ? (
                <img src={logoDisplayUrl(branding.logoUrl) ?? undefined} alt="logo" className="h-10 w-auto object-contain" />
              ) : (
                <div className="h-10 w-10 rounded-lg flex items-center justify-center font-black" style={{ background: preview.primary }}>
                  {preview.company.slice(0, 1).toUpperCase()}
                </div>
              )}
              <div>
                <div className="font-bold text-base" style={{ color: preview.primary }}>{preview.company}</div>
                {preview.contact && <div className="text-[11px] text-white/40">{preview.contact}</div>}
              </div>
            </div>
            <div className="text-xs text-white/60">
              {branding.footer?.trim() || `${preview.company} · Confidential`}
            </div>
          </div>
        </div>

        {/* Logo */}
        <div className="rounded-2xl border border-border p-5">
          <h3 className="font-bold text-sm mb-1">Logo</h3>
          <p className="text-xs text-white/40 mb-4">Upload, replace or remove your logo. PNG with transparency is recommended.</p>
          <div className="flex items-center gap-3 flex-wrap">
            {branding.logoUrl && (
              <img src={logoDisplayUrl(branding.logoUrl) ?? undefined} alt="current logo" className="h-12 w-auto object-contain rounded-lg bg-white/[0.04] px-2 py-1" />
            )}
            <label className="inline-flex items-center gap-2 border border-border bg-white/[0.04] text-white/70 hover:text-white font-semibold px-4 py-2.5 rounded-xl text-sm cursor-pointer">
              <Upload className="h-4 w-4" />
              {uploading ? "Uploading..." : branding.logoUrl ? "Replace logo" : "Upload logo"}
              <input type="file" accept="image/png,image/jpeg,image/webp,image/svg+xml" className="hidden" onChange={(e) => onLogoChange(e.target.files?.[0] ?? null)} />
            </label>
            {branding.logoUrl && (
              <button onClick={() => onLogoChange(null)} className="inline-flex items-center gap-2 border border-red-500/30 text-red-300 hover:bg-red-500/10 font-semibold px-4 py-2.5 rounded-xl text-sm">
                <Trash2 className="h-4 w-4" /> Remove
              </button>
            )}
          </div>
        </div>

        {/* Identity */}
        <div className="rounded-2xl border border-border p-5 grid sm:grid-cols-2 gap-4">
          <h3 className="font-bold text-sm sm:col-span-2">Company identity</h3>
          <Field label="Company / agency name" value={branding.companyName ?? ""} onChange={(v) => patch("companyName", v || null)} placeholder="e.g. Northside Digital" />
          <Field label="Website" value={branding.website ?? ""} onChange={(v) => patch("website", v || null)} placeholder="https://agency.example" />
          <Field label="Email" value={branding.email ?? ""} onChange={(v) => patch("email", v || null)} placeholder="team@agency.example" />
          <Field label="Telephone" value={branding.phone ?? ""} onChange={(v) => patch("phone", v || null)} placeholder="+1 555 0100" />

          <div className="sm:col-span-2">
            <span className="text-xs font-semibold text-white/60">Primary colour</span>
            <div className="flex items-center gap-2 mt-1.5">
              <input type="color" value={branding.primaryColor || "#00E676"} onChange={(e) => patch("primaryColor", e.target.value)} className="h-10 w-14 rounded-lg border border-border bg-transparent cursor-pointer" />
              <input value={branding.primaryColor ?? ""} onChange={(e) => patch("primaryColor", e.target.value || null)} placeholder="#00E676" className="h-10 rounded-xl border border-border bg-white/[0.04] px-3 text-sm text-white outline-none" />
            </div>
          </div>
          <div className="sm:col-span-2">
            <span className="text-xs font-semibold text-white/60">Secondary colour</span>
            <div className="flex items-center gap-2 mt-1.5">
              <input type="color" value={branding.secondaryColor || "#00D4FF"} onChange={(e) => patch("secondaryColor", e.target.value)} className="h-10 w-14 rounded-lg border border-border bg-transparent cursor-pointer" />
              <input value={branding.secondaryColor ?? ""} onChange={(e) => patch("secondaryColor", e.target.value || null)} placeholder="#00D4FF" className="h-10 rounded-xl border border-border bg-white/[0.04] px-3 text-sm text-white outline-none" />
            </div>
          </div>
          <Field label="Custom report footer" value={branding.footer ?? ""} onChange={(v) => patch("footer", v || null)} placeholder="Prepared by Northside Digital · Confidential" />
        </div>

        <div className="flex items-center gap-3 flex-wrap">
          <button onClick={persist} disabled={saving} className="inline-flex items-center gap-2 bg-primary hover:bg-primary/90 text-primary-foreground font-bold px-5 py-2.5 rounded-xl text-sm disabled:opacity-50">
            {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />} Save branding
          </button>
          <button onClick={reset} disabled={saving} className="inline-flex items-center gap-2 border border-border text-white/70 hover:text-white font-semibold px-4 py-2.5 rounded-xl text-sm disabled:opacity-50">
            <RotateCcw className="h-4 w-4" /> Restore defaults
          </button>
        </div>
      </div>
    </div>
  );
}
