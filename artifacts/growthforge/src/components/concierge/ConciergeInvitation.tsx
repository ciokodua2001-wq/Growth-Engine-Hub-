import { useState, useEffect } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { ConciergeBell, Sparkles, X, Loader2, Send } from "lucide-react";
import { useCurrentUser } from "@/hooks/use-current-user";

const DISMISS_KEY = "gf_concierge_dismissed";

interface ConciergeRequest {
  id: number;
  status: string;
  createdAt: string;
  businessName: string | null;
  preferredAvailability: string | null;
}

async function apiFetch<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, { credentials: "include", ...init, headers: { "Content-Type": "application/json", ...(init?.headers ?? {}) } });
  if (!res.ok) throw new Error(`${res.status}`);
  return res.json() as Promise<T>;
}

export default function ConciergeInvitation() {
  const { data: user } = useCurrentUser();
  const qc = useQueryClient();
  const [mode, setMode] = useState<"invite" | "form" | "done">("invite");
  const [hidden, setHidden] = useState(false);
  const [form, setForm] = useState({ businessName: "", timezone: "", preferredAvailability: "", comments: "" });

  const plan = (user as { plan?: string } | null)?.plan;
  const eligible = plan === "growth" || plan === "agency";

  useEffect(() => {
    if (!eligible) return;
    const raw = localStorage.getItem(DISMISS_KEY);
    if (raw === "self" || raw === "done") { setHidden(true); return; }
    if (raw && Date.now() - parseInt(raw, 10) < 24 * 3600 * 1000) setHidden(true);
  }, [eligible]);

  const { data: history } = useQuery({
    queryKey: ["concierge-mine"],
    queryFn: () => apiFetch<{ requests?: ConciergeRequest[] } | ConciergeRequest[]>("/api/concierge/request"),
    enabled: eligible && !hidden,
  });

  const submit = useMutation({
    mutationFn: () => apiFetch<{ ok: boolean }>("/api/concierge/request", { method: "POST", body: JSON.stringify(form) }),
    onSuccess: () => { setMode("done"); localStorage.setItem(DISMISS_KEY, "done"); qc.invalidateQueries({ queryKey: ["concierge-mine"] }); },
  });

  if (!eligible || hidden) return null;
  const own = Array.isArray(history) ? history : (history?.requests ?? []);
  const hasPending = own.some(r => !["completed", "cancelled"].includes(r.status));

  return (
    <div className="rounded-2xl border p-5 mb-6" style={{ background: "rgba(0,230,118,0.03)", borderColor: "rgba(0,230,118,0.18)" }}>
      <div className="flex items-start justify-between">
        <div className="flex items-center gap-2">
          <ConciergeBell className="w-4 h-4" style={{ color: "#00E676" }} />
          <span className="font-bold text-sm text-white">Personal onboarding included with your plan</span>
        </div>
        <button onClick={() => setHidden(true)} className="text-white/30 hover:text-white"><X className="w-4 h-4" /></button>
      </div>

      {mode === "invite" && (
        <>
          <p className="text-white/50 text-sm mt-2">Our team will set up your GrowthForge workspace, campaigns, and reports with you — or you can set it up yourself.</p>
          {hasPending && <p className="text-[11px] mt-2" style={{ color: "#00E676" }}>✓ Onboarding request received — we'll reach out to schedule.</p>}
          <div className="flex flex-wrap gap-2 mt-4">
            <button onClick={() => setMode("form")} className="flex items-center gap-1.5 px-4 py-2 rounded-lg text-xs font-bold text-black" style={{ background: "#00E676" }}>
              <Sparkles className="h-3 w-3" /> Request Personal Onboarding
            </button>
            <button onClick={() => { localStorage.setItem(DISMISS_KEY, "self"); setHidden(true); }} className="px-4 py-2 rounded-lg text-xs font-semibold border border-white/15 text-white/70 hover:text-white">
              Set Up Myself
            </button>
            <button onClick={() => { localStorage.setItem(DISMISS_KEY, String(Date.now())); setHidden(true); }} className="px-4 py-2 rounded-lg text-xs font-semibold text-white/40 hover:text-white">
              Remind Me Later
            </button>
          </div>
        </>
      )}

      {mode === "form" && (
        <div className="space-y-3 mt-3">
          <input value={form.businessName} onChange={e => setForm({ ...form, businessName: e.target.value })} placeholder="Business name" className="w-full px-4 py-2.5 rounded-xl text-sm text-white/80 placeholder:text-white/25 focus:outline-none" style={{ background: "rgba(255,255,255,0.04)", border: "1px solid rgba(255,255,255,0.1)" }} />
          <input value={form.timezone} onChange={e => setForm({ ...form, timezone: e.target.value })} placeholder="Timezone (e.g. America/New_York)" className="w-full px-4 py-2.5 rounded-xl text-sm text-white/80 placeholder:text-white/25 focus:outline-none" style={{ background: "rgba(255,255,255,0.04)", border: "1px solid rgba(255,255,255,0.1)" }} />
          <input value={form.preferredAvailability} onChange={e => setForm({ ...form, preferredAvailability: e.target.value })} placeholder="Preferred availability (e.g. weekdays 9–5)" className="w-full px-4 py-2.5 rounded-xl text-sm text-white/80 placeholder:text-white/25 focus:outline-none" style={{ background: "rgba(255,255,255,0.04)", border: "1px solid rgba(255,255,255,0.1)" }} />
          <textarea value={form.comments} onChange={e => setForm({ ...form, comments: e.target.value })} placeholder="Anything we should know first?" rows={2} className="w-full px-4 py-2.5 rounded-xl text-sm text-white/80 placeholder:text-white/25 focus:outline-none resize-none" style={{ background: "rgba(255,255,255,0.04)", border: "1px solid rgba(255,255,255,0.1)" }} />
          <div className="flex gap-2">
            <button onClick={() => submit.mutate()} disabled={submit.isPending} className="flex items-center gap-1.5 px-4 py-2 rounded-lg text-xs font-bold text-black disabled:opacity-50" style={{ background: "#00E676" }}>
              {submit.isPending ? <Loader2 className="h-3 w-3 animate-spin" /> : <Send className="h-3 w-3" />} Submit Request
            </button>
            <button onClick={() => setMode("invite")} className="px-4 py-2 rounded-lg text-xs font-semibold text-white/40 hover:text-white">Back</button>
          </div>
        </div>
      )}

      {mode === "done" && <p className="text-sm mt-3" style={{ color: "#00E676" }}>✓ Request received. Our team will reach out to schedule your onboarding session.</p>}
    </div>
  );
}
