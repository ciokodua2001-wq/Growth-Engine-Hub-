import { useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import {
  ConciergeBell, ChevronDown, ChevronUp, Loader2, RefreshCw, CheckCircle2,
  Clock, User, Globe, CalendarClock, StickyNote, BadgeCheck, CalendarPlus, Unplug,
} from "lucide-react";
import AdminLayout from "@/components/admin/admin-layout";

interface ConciergeRequest {
  id: number;
  userId: string;
  customerName: string | null;
  businessName: string | null;
  timezone: string | null;
  preferredAvailability: string | null;
  categories: string | null;
  comments: string | null;
  status: string;
  adminNotes: string | null;
  acknowledgedAt: string | null;
  remindedAt: string | null;
  createdAt: string;
}

async function apiFetch<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    credentials: "include",
    ...init,
    headers: { "Content-Type": "application/json", ...(init?.headers ?? {}) },
  });
  if (!res.ok) {
    let msg = `${res.status}`;
    try { const b = await res.json() as { error?: string }; if (b?.error) msg = b.error; } catch { /* ignore */ }
    throw new Error(msg);
  }
  return res.json() as Promise<T>;
}

const STATUS_OPTIONS = ["new", "acknowledged", "scheduled", "in_progress", "completed", "cancelled"] as const;
const STATUS_COLOR: Record<string, string> = {
  new: "bg-blue-500/15 text-blue-400 border-blue-500/25",
  acknowledged: "bg-amber-500/15 text-amber-400 border-amber-500/25",
  scheduled: "bg-cyan-500/15 text-cyan-400 border-cyan-500/25",
  in_progress: "bg-purple-500/15 text-purple-400 border-purple-500/25",
  completed: "bg-emerald-500/15 text-emerald-400 border-emerald-500/25",
  cancelled: "bg-white/10 text-white/50 border-white/15",
};

function timeAgo(iso: string): string {
  const d = Date.now() - new Date(iso).getTime();
  const m = Math.floor(d / 60000);
  if (m < 1) return "just now";
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  return `${Math.floor(h / 24)}d ago`;
}

function RequestRow({ req }: { req: ConciergeRequest }) {
  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState(req.status);
  const [note, setNote] = useState(req.adminNotes ?? "");
  const qc = useQueryClient();

  const update = useMutation({
    mutationFn: (body: { status?: string; adminNotes?: string }) =>
      apiFetch<{ ok: boolean }>(`/api/admin/concierge/${req.id}/status`, { method: "POST", body: JSON.stringify(body) }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["concierge"] }),
  });

  const acknowledge = useMutation({
    mutationFn: () => apiFetch<{ ok: boolean }>(`/api/admin/concierge/${req.id}/acknowledge`, { method: "POST", body: JSON.stringify({}) }),
    onSuccess: () => { setStatus("acknowledged"); qc.invalidateQueries({ queryKey: ["concierge"] }); },
  });

  const identity = req.businessName || req.customerName || "A customer";
  const overdue = req.status === "new" && Date.now() - new Date(req.createdAt).getTime() > 24 * 3600 * 1000 && !req.remindedAt;

  return (
    <div className="border border-white/8 rounded-xl overflow-hidden" style={{ background: "rgba(255,255,255,0.015)" }}>
      <button onClick={() => setOpen(v => !v)} className="w-full flex items-center gap-3 px-5 py-4 text-left hover:bg-white/[0.02]">
        <div className="w-9 h-9 rounded-full bg-white/8 flex items-center justify-center shrink-0">
          <ConciergeBell className="w-4 h-4 text-white/50" />
        </div>
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2">
            <span className="text-sm font-semibold text-white truncate">{identity}</span>
            {overdue && <span className="text-[9px] font-black px-1.5 py-0.5 rounded-full bg-red-500 text-white">OVERDUE</span>}
          </div>
          <p className="text-xs text-white/40 truncate">
            {req.timezone ?? "-"} · {req.preferredAvailability ?? "No availability"} · {timeAgo(req.createdAt)}
          </p>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <span className={`text-[10px] font-bold px-2 py-0.5 rounded-full border capitalize ${STATUS_COLOR[req.status] ?? STATUS_COLOR.cancelled}`}>{req.status.replace("_", " ")}</span>
          {open ? <ChevronUp className="h-3.5 w-3.5 text-white/30" /> : <ChevronDown className="h-3.5 w-3.5 text-white/30" />}
        </div>
      </button>

      {open && (
        <div className="border-t border-white/8 px-5 pb-5 pt-4 space-y-4">
          {req.comments && (
            <div className="rounded-xl p-4 text-sm text-white/75 whitespace-pre-wrap" style={{ background: "rgba(255,255,255,0.04)", border: "1px solid rgba(255,255,255,0.07)" }}>
              {req.comments}
            </div>
          )}
          {req.categories && (
            <div className="flex items-center gap-1.5 text-xs text-white/40"><Globe className="h-3 w-3" /> {req.categories}</div>
          )}

          <div>
            <div className="flex items-center gap-1.5 mb-2"><StickyNote className="h-3 w-3 text-white/30" /><span className="text-[11px] text-white/40 font-semibold uppercase tracking-wide">Private admin notes</span></div>
            <textarea
              value={note}
              onChange={e => setNote(e.target.value)}
              onBlur={() => { if (note !== (req.adminNotes ?? "")) update.mutate({ adminNotes: note }); }}
              rows={2}
              placeholder="Internal notes..."
              className="w-full px-4 py-3 rounded-xl text-sm text-amber-200/80 placeholder:text-white/25 focus:outline-none resize-none"
              style={{ background: "rgba(245,158,11,0.04)", border: "1px solid rgba(245,158,11,0.18)" }}
            />
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <select value={status} onChange={e => { setStatus(e.target.value); update.mutate({ status: e.target.value }); }}
              className="px-3 py-2 rounded-lg text-xs font-semibold text-white/80 focus:outline-none"
              style={{ background: "rgba(255,255,255,0.05)", border: "1px solid rgba(255,255,255,0.1)" }}>
              {STATUS_OPTIONS.map(s => <option key={s} value={s} className="text-black">{s.replace("_", " ")}</option>)}
            </select>
            {req.status !== "acknowledged" && req.status !== "completed" && (
              <button onClick={() => acknowledge.mutate()} disabled={acknowledge.isPending}
                className="flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-bold bg-[#00E676] text-black disabled:opacity-50">
                {acknowledge.isPending ? <Loader2 className="h-3 w-3 animate-spin" /> : <BadgeCheck className="h-3 w-3" />} Acknowledge
              </button>
            )}
            {req.acknowledgedAt && (
              <span className="text-[10px] text-white/30 flex items-center gap-1"><CheckCircle2 className="h-3 w-3" /> Ack {new Date(req.acknowledgedAt).toLocaleString()}</span>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

function CalendarStatus() {
  const qc = useQueryClient();
  const { data, isLoading } = useQuery({
    queryKey: ["calendar-status"],
    queryFn: () => apiFetch<{ configured: boolean; connected: boolean; status: string; googleEmail: string | null; lastSyncAt: string | null; lastError: string | null }>("/api/admin/google-calendar/status"),
    refetchInterval: 30_000,
  });
  const disconnect = useMutation({
    mutationFn: () => apiFetch<{ ok: boolean }>("/api/admin/google-calendar/disconnect", { method: "POST", body: JSON.stringify({}) }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["calendar-status"] }),
  });

  if (isLoading) return null;
  return (
    <div className="rounded-2xl border border-white/8 p-5" style={{ background: "rgba(255,255,255,0.015)" }}>
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <CalendarPlus className="w-4 h-4 text-white/50" />
          <span className="font-bold text-sm text-white">Google Calendar & Meet</span>
          {data?.connected
            ? <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-emerald-500/15 text-emerald-400 border border-emerald-500/25">CONNECTED</span>
            : <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-white/10 text-white/50 border border-white/15">{data?.configured ? "NOT CONNECTED" : "NOT CONFIGURED"}</span>}
        </div>
        {data?.connected ? (
          <button onClick={() => disconnect.mutate()} disabled={disconnect.isPending}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold border border-white/15 text-white/60 hover:text-white">
            <Unplug className="h-3 w-3" /> Disconnect
          </button>
        ) : (
          <a href="/api/admin/google-calendar/authorize"
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold text-black" style={{ background: "#00E676" }}>
            <CalendarPlus className="h-3 w-3" /> Connect Google Calendar
          </a>
        )}
      </div>
      {data?.googleEmail && <p className="text-xs text-white/40 mt-2">Connected as {data.googleEmail}{data.lastSyncAt ? ` · last sync ${new Date(data.lastSyncAt).toLocaleString()}` : ""}</p>}
      {data?.lastError && <p className="text-xs text-red-400 mt-1">Error: {data.lastError}</p>}
      {!data?.configured && <p className="text-xs text-amber-300/70 mt-2">Set GOOGLE_CALENDAR_CLIENT_ID / GOOGLE_CALENDAR_CLIENT_SECRET / GOOGLE_CALENDAR_REDIRECT_URI to enable.</p>}
    </div>
  );
}

export default function AdminConcierge() {
  const qc = useQueryClient();
  const { data, isLoading, isError } = useQuery({
    queryKey: ["concierge"],
    queryFn: () => apiFetch<{ requests: ConciergeRequest[]; notifications: { id: number; type: string }[] }>("/api/admin/concierge"),
    refetchInterval: 30_000,
  });

  const requests = data?.requests ?? [];
  const unread = (data?.notifications ?? []).filter(n => n.type === "onboarding_request").length;
  const active = requests.filter(r => !["completed", "cancelled"].includes(r.status)).length;

  return (
    <AdminLayout>
      <div className="p-6 md:p-8 space-y-6">
        <div className="flex items-center justify-between">
          <div>
            <h1 className="text-2xl font-black text-white tracking-tight flex items-center gap-2">
              Concierge Requests
              {unread > 0 && <span className="text-[10px] font-black px-2 py-0.5 rounded-full bg-red-500 text-white">{unread}</span>}
            </h1>
            <p className="text-white/40 text-sm mt-0.5">Personal onboarding requests from Growth & Agency customers</p>
          </div>
          <button onClick={() => qc.invalidateQueries({ queryKey: ["concierge"] })}
            className="flex items-center gap-1.5 text-xs text-white/40 hover:text-white border border-white/10 hover:border-white/25 px-3 py-1.5 rounded-lg">
            <RefreshCw className="h-3 w-3" /> Refresh
          </button>
        </div>

        <CalendarStatus />

        <div className="grid grid-cols-3 gap-4">
          <div className="p-4 rounded-2xl border border-white/8"><div className="text-2xl font-black text-white">{active}</div><div className="text-xs text-white/40">Active requests</div></div>
          <div className="p-4 rounded-2xl border border-white/8"><div className="text-2xl font-black text-white">{unread}</div><div className="text-xs text-white/40">Unread onboarding</div></div>
          <div className="p-4 rounded-2xl border border-white/8"><div className="text-2xl font-black text-white">{requests.length}</div><div className="text-xs text-white/40">Total</div></div>
        </div>

        {isLoading && <div className="flex items-center justify-center py-16 gap-3"><Loader2 className="w-5 h-5 animate-spin text-white/30" /><span className="text-white/30 text-sm">Loading...</span></div>}
        {isError && <div className="py-16 text-center text-white/40 text-sm">Failed to load concierge requests.</div>}
        {!isLoading && !isError && requests.length === 0 && (
          <div className="py-16 text-center rounded-2xl border border-white/8"><ConciergeBell className="w-12 h-12 text-white/10 mx-auto mb-3" /><div className="text-white/50 font-semibold">No onboarding requests yet</div><div className="text-white/30 text-sm mt-1">Growth & Agency onboarding requests will appear here.</div></div>
        )}
        {!isLoading && !isError && requests.length > 0 && (
          <div className="space-y-3">
            <div className="flex items-center gap-2 text-xs text-white/30 px-1"><Clock className="h-3 w-3" /><span>New requests left unacknowledged for 24h are flagged overdue + auto-reminded.</span></div>
            {requests.map(r => <RequestRow key={r.id} req={r} />)}
          </div>
        )}
      </div>
    </AdminLayout>
  );
}
