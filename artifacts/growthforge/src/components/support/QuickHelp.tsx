import { useEffect, useMemo, useState } from "react";
import { Sheet, SheetContent, SheetTitle, SheetDescription } from "@/components/ui/sheet";
import { Button } from "@/components/ui/button";

type Ticket = {
  id: number; reference: string | null; subject: string; status: string; priority: string;
  category: string; createdAt: string; updatedAt: string;
};
type Message = { id: number; role: "customer" | "ai" | "admin"; body: string; createdAt: string };

const API = "/api";

async function apiFetch<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    credentials: "include",
    ...init,
    headers: { "Content-Type": "application/json", ...(init?.headers ?? {}) },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((body as { error?: string })?.error ?? `${res.status}`);
  return body as T;
}

// ── Searchable help articles (mirrors DEFAULT_SUPPORT_KNOWLEDGE) ──────────────
const ARTICLES: Array<{ title: string; section: string; body: string }> = [
  { title: "What plans are available?", section: "Billing & subscriptions", body: "Starter $39/mo (120 video s, 5 GB), Get-Going $99/mo (300 s, 15 GB), Growth $249/mo (750 s, 50 GB), Agency $599/mo (1,800 s, 150 GB)." },
  { title: "What does the free trial include?", section: "Getting started", body: "The free trial has lifetime limits on AI content, images and promotional videos. No credit card required. Upgrade to remove limits." },
  { title: "How does trial AI usage work?", section: "Getting started", body: "Trial AI copy uses WaveSpeed, not Google. Spend is shared across website analysis, competitor research, strategy, social, email and Forge chat. You will see a notice around $0.11 and generation stops at $0.14. Identical retries are not charged twice." },
  { title: "How does Campaign Builder work?", section: "Campaign Builder", body: "Paid plans can generate social, email and ads together. If a build is interrupted, allowances are not consumed. Retrying the same request after success returns the saved campaign." },
  { title: "How do video generation seconds work?", section: "Commercial Video Studio", body: "Each render consumes seconds from your monthly allowance. Monthly seconds renew on your billing cycle. Purchased seconds never expire and are used after included monthly seconds." },
  { title: "What video lengths can I create?", section: "Commercial Video Studio", body: "15, 30, 45 or 60-second commercials." },
  { title: "How do video packs work?", section: "Billing & subscriptions", body: "Quick Boost 60s/$10, Starter Boost 120s/$19, Creator Pack 300s/$45, Business Pack 600s/$85, Agency Pack 1,200s/$160. One-time purchase; never expires." },
  { title: "A video generation failed - what now?", section: "Troubleshooting", body: "Failed generations are not charged to your wallet. If it keeps failing, open a ticket and we'll investigate." },
  { title: "My purchased seconds are missing.", section: "Billing & subscriptions", body: "Contact support and we'll verify your purchase against your account and credit it back if needed." },
  { title: "How do I cancel my subscription?", section: "Billing & subscriptions", body: "Cancel in Settings. Access continues until the end of the paid period. Refund requests are reviewed by a human." },
  { title: "How does upgrading mid-cycle work?", section: "Billing & subscriptions", body: "Your existing subscription is changed - you never get a second subscription. You're credited for the unused time on your current plan and charged only for the rest of the new plan based on the days left. The exact amount is shown before you confirm." },
  { title: "Why does my upgrade amount vary?", section: "Billing & subscriptions", body: "Because it's based on the time left in your billing period. Halfway through a 30-day period you pay about half the price difference today; the full new monthly price applies from your next renewal." },
  { title: "Which features unlock immediately after an upgrade?", section: "Billing & subscriptions", body: "Everything you unlocked: Commercial Video Studio, white-label reports, advanced analytics and higher storage, project, brand, social-account and team limits. Only metered monthly allowances are scaled to the time left in your period." },
  { title: "When do my extra monthly allowances arrive?", section: "Billing & subscriptions", body: "Your remaining monthly allowances increase straight away by the extra capacity for the time left in your billing period, and your full new allowance starts at your next renewal." },
  { title: "Do I lose purchased video time or blueprints?", section: "Billing & subscriptions", body: "Never. Purchased video seconds and blueprints stay in your wallet through upgrades, downgrades and cancellations, and are used after your included monthly capacity." },
  { title: "How do downgrades work?", section: "Billing & subscriptions", body: "A downgrade takes effect at the end of your paid period. You keep your current plan and allowances until then, and you can withdraw the change before it applies. Nothing you've created is deleted." },
  { title: "What happens if my payment fails?", section: "Billing & subscriptions", body: "If an upgrade payment is declined you're not charged and your current plan stays as it is. If your bank asks for extra verification, your features unlock automatically once the payment completes." },
  { title: "How do I schedule social posts?", section: "Social scheduling", body: "Connect Facebook/Instagram in the Calendar, then create and schedule posts. Some platforms are reminder-only." },
  { title: "What is personal onboarding?", section: "Personal onboarding", body: "Growth and Agency plans include complimentary personal setup assistance. Request it from Help & Support." },
  { title: "How do I white-label reports?", section: "White-label reporting", body: "Growth and Agency customers can customise their logo, business name, colours and contact details for reports." },
  { title: "How do I manage my team?", section: "Agency team management", body: "Agency owners can invite team members. The Agency plan includes one owner plus up to five additional members." },
];

type Tab = "help" | "ai" | "tickets" | "contact";

export function QuickHelp({ open, onOpenChange }: { open: boolean; onOpenChange: (v: boolean) => void }) {
  const [tab, setTab] = useState<Tab>("help");
  const [query, setQuery] = useState("");
  const [aiInput, setAiInput] = useState("");
  const [aiReply, setAiReply] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [tickets, setTickets] = useState<Ticket[]>([]);
  const [thread, setThread] = useState<Message[]>([]);
  const [activeRef, setActiveRef] = useState<string | null>(null);
  const [followUp, setFollowUp] = useState("");
  const [form, setForm] = useState({ name: "", email: "", subject: "", message: "" });
  const [done, setDone] = useState<string | null>(null);

  const section = useMemo(() => {
    const path = typeof window !== "undefined" ? window.location.pathname.toLowerCase() : "";
    if (path.includes("video")) return "Commercial Video Studio";
    if (path.includes("image")) return "Creative Image Studio";
    if (path.includes("asset")) return "Asset Library";
    if (path.includes("billing") || path.includes("plan") || path.includes("settings") || path.includes("wallet")) return "Billing & subscriptions";
    if (path.includes("campaign")) return "Campaign Builder";
    if (path.includes("calendar") || path.includes("social") || path.includes("schedul")) return "Social scheduling";
    if (path.includes("agency") || path.includes("team") || path.includes("white")) return "Agency team management";
    if (path.includes("seo")) return "SEO";
    return "";
  }, []);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    const base = q ? ARTICLES.filter((a) => (a.title + a.section + a.body).toLowerCase().includes(q)) : ARTICLES;
    if (!section) return base;
    // Context-sensitive: relevant-section articles first.
    return [...base].sort((a, b) => {
      const am = a.section === section ? 0 : 1;
      const bm = b.section === section ? 0 : 1;
      return am - bm;
    });
  }, [query, section]);

  useEffect(() => {
    if (!open) return;
    setDone(null);
    if (tab === "tickets") loadTickets();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, tab]);

  async function loadTickets() {
    try {
      const { tickets } = await apiFetch<{ tickets: Ticket[] }>(`${API}/support/my-tickets`);
      setTickets(tickets);
    } catch { setTickets([]); }
  }

  async function openThread(ref: string) {
    setActiveRef(ref);
    try {
      const { messages } = await apiFetch<{ ticket: Ticket; messages: Message[] }>(`${API}/support/tickets/${ref}`);
      setThread(messages);
    } catch { setThread([]); }
  }

  const [offerEscalation, setOfferEscalation] = useState(false);

  async function askAi() {
    if (!aiInput.trim()) return;
    setBusy(true); setAiReply(null); setOfferEscalation(false);
    try {
      const r = await apiFetch<{ response: string; offerEscalation?: boolean; critical?: boolean }>(`${API}/support/ai-question`, {
        method: "POST", body: JSON.stringify({ question: aiInput.trim() }),
      });
      setAiReply(r.response);
      setOfferEscalation(!!r.offerEscalation);
      setAiInput("");
    } catch {
      setAiReply("I couldn't reach the assistant right now. Please use Contact Support and a human will help you.");
      setOfferEscalation(true);
    } finally { setBusy(false); }
  }

  async function sendFollowUp() {
    if (!followUp.trim() || !activeRef) return;
    setBusy(true);
    try {
      await apiFetch(`${API}/support/tickets/${activeRef}/messages`, { method: "POST", body: JSON.stringify({ body: followUp.trim() }) });
      setFollowUp(""); await openThread(activeRef);
    } finally { setBusy(false); }
  }

  async function submitContact() {
    if (!form.message.trim()) return;
    setBusy(true); setDone(null);
    try {
      const { reference, escalated } = await apiFetch<{ reference: string; escalated: boolean }>(`${API}/support/tickets`, {
        method: "POST", body: JSON.stringify({ name: form.name || "Customer", email: form.email, subject: form.subject || "Support request", message: form.message.trim() + "\n\n(I would like to speak to a human.)" }),
      });
      setDone(`Request received. Reference: ${reference}.${escalated ? " A human will be in touch." : ""}`);
      setForm({ name: "", email: "", subject: "", message: "" });
    } finally { setBusy(false); }
  }

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent side="right" className="w-[420px] max-w-[92vw] p-0 flex flex-col bg-[#040B14] text-slate-200 border-l border-white/10">
        <SheetTitle className="sr-only">Help & Support</SheetTitle>
        <SheetDescription className="sr-only">Quick help, AI support, tickets and contact</SheetDescription>

        <div className="flex items-center gap-2 px-5 py-4 border-b border-white/10">
          <span className="text-[#00E676] font-black text-lg">⚡</span>
          <span className="font-semibold text-white">Help & Support</span>
        </div>

        <div className="grid grid-cols-4 border-b border-white/10 text-xs">
          {([["help", "Quick Help"], ["ai", "Ask AI"], ["tickets", "My Tickets"], ["contact", "Contact"]] as const).map(([k, label]) => (
            <button key={k} onClick={() => setTab(k)}
              className={`py-2.5 font-medium ${tab === k ? "text-[#00E676] border-b-2 border-[#00E676]" : "text-slate-400 hover:text-slate-200"}`}>
              {label}
            </button>
          ))}
        </div>

        <div className="flex-1 overflow-y-auto px-5 py-4">
          {tab === "help" && (
            <div className="space-y-4">
              <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search help articles..."
                className="w-full rounded-lg bg-white/5 border border-white/10 px-3 py-2 text-sm text-white placeholder:text-slate-500 focus:outline-none focus:border-[#00E676]/50" />
              {filtered.length === 0 && <p className="text-sm text-slate-400">No articles match "{query}".</p>}
              {filtered.map((a) => (
                <details key={a.title} className="rounded-lg bg-white/[0.03] border border-white/10 px-4 py-3">
                  <summary className="cursor-pointer text-sm font-medium text-white">{a.title} <span className="text-slate-500 text-xs">({a.section})</span></summary>
                  <p className="mt-2 text-sm text-slate-300 leading-relaxed">{a.body}</p>
                </details>
              ))}
            </div>
          )}

          {tab === "ai" && (
            <div className="space-y-3">
              <p className="text-xs text-slate-400">Ask about plans, video time, packs, billing or how a feature works.</p>
              <div className="rounded-lg bg-white/[0.03] border border-white/10 p-3 text-sm text-slate-300 whitespace-pre-wrap">{aiReply ?? "Ask me a question below."}</div>
              <div className="flex gap-2">
                <input value={aiInput} onChange={(e) => setAiInput(e.target.value)} onKeyDown={(e) => e.key === "Enter" && askAi()}
                  placeholder="e.g. How much video time do I get on Growth?" className="flex-1 rounded-lg bg-white/5 border border-white/10 px-3 py-2 text-sm text-white placeholder:text-slate-500 focus:outline-none focus:border-[#00E676]/50" />
                <Button onClick={askAi} disabled={busy || !aiInput.trim()} className="bg-[#00E676] text-[#040B14] hover:bg-[#00e676]/90">{busy ? "..." : "Ask"}</Button>
              </div>
              {offerEscalation && (
                <button onClick={() => setTab("contact")} className="w-full rounded-lg bg-red-500/15 border border-red-500/30 px-3 py-2 text-sm font-medium text-red-200 hover:bg-red-500/25">
                  Escalate to a human →
                </button>
              )}
              <p className="text-xs text-slate-500">Need a person? Go to <button onClick={() => setTab("contact")} className="text-[#00E676] underline">Contact</button>.</p>
            </div>
          )}

          {tab === "tickets" && (
            <div className="space-y-3">
              {!activeRef && tickets.length === 0 && <p className="text-sm text-slate-400">No tickets yet. Use Contact to start one.</p>}
              {!activeRef && tickets.map((t) => (
                <button key={t.id} onClick={() => openThread(t.reference ?? String(t.id))}
                  className="w-full text-left rounded-lg bg-white/[0.03] border border-white/10 px-4 py-3">
                  <div className="flex justify-between items-center">
                    <span className="text-sm font-medium text-white">{t.subject}</span>
                    <span className={`text-[10px] uppercase px-2 py-0.5 rounded ${t.status === "resolved" ? "bg-emerald-500/20 text-emerald-300" : t.status === "escalated" ? "bg-red-500/20 text-red-300" : "bg-white/10 text-slate-300"}`}>{t.status}</span>
                  </div>
                  <div className="text-xs text-slate-500 mt-1">{t.reference} · {t.priority} · {new Date(t.createdAt).toLocaleDateString()}</div>
                </button>
              ))}
              {activeRef && (
                <div className="space-y-3">
                  <button onClick={() => { setActiveRef(null); setThread([]); }} className="text-xs text-slate-400 hover:text-white">← Back to tickets</button>
                  {thread.map((m) => (
                    <div key={m.id} className={`rounded-lg px-3 py-2 text-sm border ${m.role === "customer" ? "bg-[#00E676]/10 border-[#00E676]/20 text-slate-200 ml-4" : m.role === "ai" ? "bg-white/[0.03] border-white/10 text-slate-300" : "bg-sky-500/10 border-sky-500/20 text-sky-200"}`}>
                      <div className="text-[10px] uppercase text-slate-500 mb-0.5">{m.role === "customer" ? "You" : m.role === "ai" ? "AI assistant" : "Support team"}</div>
                      {m.body}
                    </div>
                  ))}
                  <div className="flex gap-2">
                    <input value={followUp} onChange={(e) => setFollowUp(e.target.value)} placeholder="Reply..." className="flex-1 rounded-lg bg-white/5 border border-white/10 px-3 py-2 text-sm text-white focus:outline-none focus:border-[#00E676]/50" />
                    <Button onClick={sendFollowUp} disabled={busy || !followUp.trim()} className="bg-[#00E676] text-[#040B14]">Send</Button>
                  </div>
                </div>
              )}
            </div>
          )}

          {tab === "contact" && (
            <div className="space-y-3">
              {done && <div className="rounded-lg bg-emerald-500/10 border border-emerald-500/30 p-3 text-sm text-emerald-200">{done}</div>}
              <input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="Your name" className="w-full rounded-lg bg-white/5 border border-white/10 px-3 py-2 text-sm text-white placeholder:text-slate-500 focus:outline-none focus:border-[#00E676]/50" />
              <input value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} placeholder="Email" className="w-full rounded-lg bg-white/5 border border-white/10 px-3 py-2 text-sm text-white placeholder:text-slate-500 focus:outline-none focus:border-[#00E676]/50" />
              <input value={form.subject} onChange={(e) => setForm({ ...form, subject: e.target.value })} placeholder="Subject" className="w-full rounded-lg bg-white/5 border border-white/10 px-3 py-2 text-sm text-white placeholder:text-slate-500 focus:outline-none focus:border-[#00E676]/50" />
              <textarea value={form.message} onChange={(e) => setForm({ ...form, message: e.target.value })} placeholder="Describe the issue..." rows={5} className="w-full rounded-lg bg-white/5 border border-white/10 px-3 py-2 text-sm text-white placeholder:text-slate-500 focus:outline-none focus:border-[#00E676]/50" />
              <Button onClick={submitContact} disabled={busy || !form.message.trim()} className="w-full bg-[#00E676] text-[#040B14] hover:bg-[#00e676]/90">Contact Human Support</Button>
            </div>
          )}
        </div>
      </SheetContent>
    </Sheet>
  );
}

export function QuickHelpButton() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button onClick={() => setOpen(true)} aria-label="Help & Support"
        className="fixed bottom-5 right-5 z-50 flex h-12 w-12 items-center justify-center rounded-full bg-[#00E676] text-[#040B14] shadow-lg shadow-black/40 hover:bg-[#00e676]/90 text-xl font-black">
        ?
      </button>
      <QuickHelp open={open} onOpenChange={setOpen} />
    </>
  );
}
