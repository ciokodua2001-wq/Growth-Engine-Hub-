import { useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import {
  ConciergeBell, ChevronDown, ChevronUp, Loader2, RefreshCw, CheckCircle2, Video,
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
  reference: string | null;
  plan: string | null;
  durationMinutes: number | null;
  email: string | null;
  projectId: number | null;
  website: string | null;
  appointmentAt: string | null;
  adminLocalRange?: string | null;
  customerLocalRange?: string | null;
  meetLink: string | null;
  eventId: string | null;
  confirmedAt: string | null;
  completedAt: string | null;
  cancelledReason: string | null;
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

// Authoritative onboarding lifecycle statuses (shared with the backend).
const STATUS_OPTIONS = ["requested", "awaiting_confirmation", "confirmed", "reschedule_requested", "completed", "cancelled", "no_show", "action_required"] as const;
const STATUS_COLOR: Record<string, string> = {
  requested: "bg-blue-500/15 text-blue-400 border-blue-500/25",
  awaiting_confirmation: "bg-amber-500/15 text-amber-400 border-amber-500/25",
  confirmed: "bg-cyan-500/15 text-cyan-400 border-cyan-500/25",
  reschedule_requested: "bg-purple-500/15 text-purple-400 border-purple-500/25",
  completed: "bg-emerald-500/15 text-emerald-400 border-emerald-500/25",
  cancelled: "bg-white/10 text-white/50 border-white/15",
  no_show: "bg-red-500/15 text-red-400 border-red-500/25",
  action_required: "bg-orange-500/15 text-orange-400 border-orange-500/25",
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

function endOf(iso: string, durationMinutes: number): string {
  return new Date(new Date(iso).getTime() + durationMinutes * 60_000).toISOString();
}
function fmtLocal(iso: string | null, tz?: string | null): string {
  if (!iso) return "—";
  try { return new Date(iso).toLocaleString(undefined, { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZone: tz || "UTC" }); }
  catch { return new Date(iso).toLocaleString(); }
}
function parseCategories(s: string | null): string[] {
  if (!s) return [];
  try { const v = JSON.parse(s); return Array.isArray(v) ? v : []; }
  catch { return s.split(",").map(x => x.trim()).filter(Boolean); }
}

function Detail({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex flex-col">
      <span className="text-[10px] text-white/35 font-semibold uppercase tracking-wide">{label}</span>
      <span className="text-white/80 break-words">{value}</span>
    </div>
  );
}
function ActionBtn({ label, onClick, primary }: { label: string; onClick: () => void; primary?: boolean }) {
  return (
    <button onClick={onClick}
      className={`flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-semibold ${primary ? "bg-[#00E676] text-black" : "border border-white/15 text-white/70 hover:text-white"}`}>
      {label}
    </button>
  );
}

function RequestRow({ req, adminTz }: { req: ConciergeRequest; adminTz: string }) {
  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState(req.status);
  const [note, setNote] = useState(req.adminNotes ?? "");
  const qc = useQueryClient();

  const update = useMutation({
    mutationFn: (body: { status?: string; adminNotes?: string }) =>
      apiFetch<{ ok: boolean }>(`/api/admin/concierge/${req.id}/status`, { method: "POST", body: JSON.stringify(body) }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["concierge"] }),
  });

  const identity = req.businessName || req.customerName || "A customer";
  const overdue = req.status === "requested" && Date.now() - new Date(req.createdAt).getTime() > 24 * 3600 * 1000 && !req.remindedAt;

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
            {req.appointmentAt ? `${req.adminLocalRange ?? fmtLocal(req.appointmentAt, adminTz)} · ${req.durationMinutes ?? 30} min` : "Not yet scheduled"} · {timeAgo(req.createdAt)}
          </p>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <span className={`text-[10px] font-bold px-2 py-0.5 rounded-full border capitalize ${STATUS_COLOR[req.status] ?? STATUS_COLOR.cancelled}`}>{req.status.replace("_", " ")}</span>
          {open ? <ChevronUp className="h-3.5 w-3.5 text-white/30" /> : <ChevronDown className="h-3.5 w-3.5 text-white/30" />}
        </div>
      </button>

      {open && (
        <div className="border-t border-white/8 px-5 pb-5 pt-4 space-y-4">
          {/* Booking details */}
          <div className="grid sm:grid-cols-2 gap-x-6 gap-y-2 text-sm">
            <Detail label="Customer" value={req.customerName || "—"} />
            <Detail label="Business" value={req.businessName || "—"} />
            <Detail label="Email" value={req.email || "—"} />
            <Detail label="Website" value={req.website || "—"} />
            <Detail label="Tier" value={(req.plan || "—").replace(/^\w/, m => m.toUpperCase())} />
            <Detail label="Reference" value={req.reference || "—"} />
            <Detail label="Project / workspace" value={req.projectId ? `#${req.projectId}` : "—"} />
            <Detail label="Duration" value={`${req.durationMinutes ?? 30} minutes`} />
            <Detail label="Appointment" value={req.adminLocalRange ? `${req.adminLocalRange} (${adminTz})` : (req.appointmentAt ? `${fmtLocal(req.appointmentAt, adminTz)} – ${fmtLocal(endOf(req.appointmentAt, req.durationMinutes ?? 30), adminTz)} (${adminTz})` : "—")} />
            <Detail label="Customer's time" value={req.customerLocalRange ? `${req.customerLocalRange} (${req.timezone || "UTC"})` : (req.appointmentAt ? `${fmtLocal(req.appointmentAt, req.timezone)} – ${fmtLocal(endOf(req.appointmentAt, req.durationMinutes ?? 30), req.timezone)} (${req.timezone || "UTC"})` : "—")} />
          </div>

          {parseCategories(req.categories).length > 0 && (
            <div>
              <div className="text-[11px] text-white/40 font-semibold uppercase tracking-wide mb-2">Requested assistance</div>
              <div className="flex flex-wrap gap-1.5">
                {parseCategories(req.categories).map(t => (
                  <span key={t} className="text-[11px] font-semibold px-2 py-0.5 rounded-full bg-[#00E676]/15 text-[#00E676] border border-[#00E676]/25">{t}</span>
                ))}
              </div>
            </div>
          )}

          {req.comments && (
            <div>
              <div className="text-[11px] text-white/40 font-semibold uppercase tracking-wide mb-2">Customer notes</div>
              <div className="rounded-xl p-4 text-sm text-white/75 whitespace-pre-wrap" style={{ background: "rgba(255,255,255,0.04)", border: "1px solid rgba(255,255,255,0.07)" }}>{req.comments}</div>
            </div>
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

          {/* Contextual actions */}
          <div className="flex flex-wrap items-center gap-2">
            {["requested", "awaiting_confirmation"].includes(req.status) && (
              <>
                <ActionBtn onClick={() => { setStatus("confirmed"); update.mutate({ status: "confirmed" }); }} primary label="Confirm Appointment" />
                <ActionBtn onClick={() => update.mutate({ status: "reschedule_requested" })} label="Propose Another Time" />
                <ActionBtn onClick={() => update.mutate({ status: "cancelled" })} label="Decline" />
              </>
            )}
            {req.status === "confirmed" && (
              <>
                {req.meetLink && <a href={req.meetLink} target="_blank" rel="noreferrer" className="flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-bold bg-[#00E676] text-black"><Video className="h-3 w-3" /> Join Google Meet</a>}
                {req.eventId && <a href={`https://calendar.google.com/calendar/event?eid=${encodeURIComponent(req.eventId)}`} target="_blank" rel="noreferrer" className="flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-semibold border border-white/15 text-white/70 hover:text-white"><CalendarPlus className="h-3 w-3" /> Open Calendar</a>}
                <ActionBtn onClick={() => update.mutate({ status: "reschedule_requested" })} label="Reschedule" />
                <ActionBtn onClick={() => update.mutate({ status: "cancelled" })} label="Cancel Appointment" />
                <ActionBtn onClick={() => update.mutate({ status: "completed" })} label="Mark Completed" />
                <ActionBtn onClick={() => update.mutate({ status: "no_show" })} label="Mark No-show" />
              </>
            )}
            {req.status === "completed" && (
              <span className="text-xs text-white/40 flex items-center gap-1.5"><CheckCircle2 className="h-3.5 w-3.5 text-emerald-400" /> Completed {req.completedAt ? new Date(req.completedAt).toLocaleDateString() : ""}</span>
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

const TAB_LIST = [
  { id: "overview", label: "Overview" },
  { id: "calendar", label: "Calendar" },
  { id: "requests", label: "Requests" },
  { id: "availability", label: "Availability" },
  { id: "settings", label: "Settings" },
] as const;
type TabId = (typeof TAB_LIST)[number]["id"];

interface Avail { adminTimezone: string; weekdays: string; startTime: string; endTime: string; bufferMinutes: number; minNoticeHours: number; maxAdvanceDays: number; maxPerDay: number; maxPerWeek: number; paused: boolean; vacationMode: boolean; pausedMessage: string; blockedDates: string; autoConfirm: boolean; }

const WEEKDAYS = ["Sunday","Monday","Tuesday","Wednesday","Thursday","Friday","Saturday"];

function AvailabilityTab() {
  const qc = useQueryClient();
  const { data, isLoading } = useQuery({ queryKey: ["onboarding-availability"], queryFn: () => apiFetch<Avail>("/api/admin/onboarding/availability") });
  const [form, setForm] = useState<Partial<Avail> | null>(null);
  const [saved, setSaved] = useState(false);
  const f = (form ?? data) as Avail | undefined;
  const weekdays = (f?.weekdays ?? "2,3,4").split(",").map(Number);

  const save = useMutation({
    mutationFn: (body: Partial<Avail>) => apiFetch<{ ok: boolean }>("/api/admin/onboarding/availability", { method: "POST", body: JSON.stringify(body) }),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ["onboarding-availability"] }); setSaved(true); setTimeout(() => setSaved(false), 2000); },
  });

  if (isLoading || !f) return <div className="py-16 text-center text-white/30 text-sm">Loading availability…</div>;

  const set = (k: keyof Avail, v: unknown) => setForm(prev => ({ ...(prev ?? data), [k]: v }));

  return (
    <div className="space-y-5">
      <div className="grid md:grid-cols-2 gap-5">
        <div className="rounded-2xl border border-white/8 p-5 space-y-4" style={{ background: "rgba(255,255,255,0.015)" }}>
          <div className="font-bold text-sm text-white">Working hours</div>
          <div className="space-y-2">
            {WEEKDAYS.map((d, i) => {
              const on = weekdays.includes(i);
              return (
                <label key={d} className="flex items-center gap-3 text-sm text-white/70">
                  <input type="checkbox" checked={on} onChange={e => { const nw = e.target.checked ? [...new Set([...weekdays, i])].sort((a,b)=>a-b) : weekdays.filter(x=>x!==i); set("weekdays", nw.join(",")); }} className="accent-[#00E676]" />
                  <span className={on ? "text-white" : "text-white/40"}>{d}</span>
                </label>
              );
            })}
          </div>
          <div className="flex gap-3 pt-2">
            <label className="flex-1"><span className="text-[11px] text-white/40">Start</span>
              <input type="time" value={f.startTime} onChange={e => set("startTime", e.target.value)} className="mt-1 w-full px-3 py-2 rounded-lg text-sm text-white bg-white/5 border border-white/10" />
            </label>
            <label className="flex-1"><span className="text-[11px] text-white/40">End</span>
              <input type="time" value={f.endTime} onChange={e => set("endTime", e.target.value)} className="mt-1 w-full px-3 py-2 rounded-lg text-sm text-white bg-white/5 border border-white/10" />
            </label>
          </div>
          <label className="block"><span className="text-[11px] text-white/40">Buffer (minutes)</span>
            <input type="number" value={f.bufferMinutes} onChange={e => set("bufferMinutes", Number(e.target.value))} className="mt-1 w-full px-3 py-2 rounded-lg text-sm text-white bg-white/5 border border-white/10" />
          </label>
        </div>

        <div className="rounded-2xl border border-white/8 p-5 space-y-4" style={{ background: "rgba(255,255,255,0.015)" }}>
          <div className="font-bold text-sm text-white">Limits & window</div>
          {(["minNoticeHours","maxAdvanceDays","maxPerDay","maxPerWeek"] as const).map(k => (
            <label key={k} className="block"><span className="text-[11px] text-white/40">{k === "minNoticeHours" ? "Minimum notice (hours)" : k === "maxAdvanceDays" ? "Booking window (days)" : k === "maxPerDay" ? "Max per day" : "Max per week"}</span>
              <input type="number" value={f[k]} onChange={e => set(k, Number(e.target.value))} className="mt-1 w-full px-3 py-2 rounded-lg text-sm text-white bg-white/5 border border-white/10" />
            </label>
          ))}
          <div className="flex flex-col gap-2 pt-1">
            <label className="flex items-center gap-2 text-sm text-white/70"><input type="checkbox" checked={f.paused} onChange={e => set("paused", e.target.checked)} className="accent-[#00E676]" /> Pause bookings</label>
            <label className="flex items-center gap-2 text-sm text-white/70"><input type="checkbox" checked={f.vacationMode} onChange={e => set("vacationMode", e.target.checked)} className="accent-[#00E676]" /> Vacation mode</label>
            <label className="flex items-center gap-2 text-sm text-white/70"><input type="checkbox" checked={f.autoConfirm} onChange={e => set("autoConfirm", e.target.checked)} className="accent-[#00E676]" /> Automatic confirmation</label>
          </div>
        </div>
      </div>

      <div className="flex items-center gap-3">
        <button onClick={() => save.mutate(form ?? {})} disabled={save.isPending} className="px-4 py-2 rounded-lg text-sm font-bold bg-[#00E676] text-black disabled:opacity-50">{save.isPending ? "Saving…" : "Save settings"}</button>
        <button onClick={() => { setForm(null); save.mutate({ adminTimezone: "America/Edmonton", weekdays: "2,3,4", startTime: "10:00", endTime: "14:00", bufferMinutes: 15, minNoticeHours: 24, maxAdvanceDays: 14, maxPerDay: 3, maxPerWeek: 9, paused: false, vacationMode: false, pausedMessage: "", blockedDates: "[]", autoConfirm: false }); }} className="px-4 py-2 rounded-lg text-sm font-semibold border border-white/15 text-white/60 hover:text-white">Restore defaults</button>
        {saved && <span className="text-xs text-emerald-400 font-semibold">Saved ✓</span>}
      </div>
    </div>
  );
}

function CalendarMonth({ requests }: { requests: ConciergeRequest[] }) {
  const [cursor, setCursor] = useState(() => { const d = new Date(); return new Date(d.getFullYear(), d.getMonth(), 1); });
  const year = cursor.getFullYear(), month = cursor.getMonth();
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  const firstDow = new Date(year, month, 1).getDay();
  const byDay: Record<string, ConciergeRequest[]> = {};
  for (const r of requests) if (r.appointmentAt) { const d = new Date(r.appointmentAt); if (d.getFullYear() === year && d.getMonth() === month) { const k = d.getDate(); (byDay[k] ??= []).push(r); } }
  return (
    <div className="rounded-2xl border border-white/8 p-5" style={{ background: "rgba(255,255,255,0.015)" }}>
      <div className="flex items-center justify-between mb-4">
        <button onClick={() => setCursor(new Date(year, month - 1, 1))} className="text-white/60 hover:text-white text-sm">‹</button>
        <div className="text-white font-bold text-sm">{cursor.toLocaleString("en-US", { month: "long", year: "numeric" })}</div>
        <div className="flex gap-2">
          <button onClick={() => setCursor(new Date(new Date().getFullYear(), new Date().getMonth(), 1))} className="text-xs text-white/50 hover:text-white">Today</button>
          <button onClick={() => setCursor(new Date(year, month + 1, 1))} className="text-white/60 hover:text-white text-sm">›</button>
        </div>
      </div>
      <div className="grid grid-cols-7 gap-1 text-center text-[10px] text-white/40 mb-1">{[...Array(7)].map((_, i) => <div key={i}>{["Sun","Mon","Tue","Wed","Thu","Fri","Sat"][i]}</div>)}</div>
      <div className="grid grid-cols-7 gap-1">
        {[...Array(firstDow)].map((_, i) => <div key={"b"+i} />)}
        {[...Array(daysInMonth)].map((_, i) => { const day = i + 1; const apps = byDay[day] ?? []; return (
          <div key={day} className="min-h-[52px] rounded-lg border border-white/5 p-1 text-left">
            <div className="text-[10px] text-white/50">{day}</div>
            {apps.slice(0, 2).map(a => <div key={a.id} className="mt-0.5 text-[8px] truncate px-1 py-0.5 rounded" style={{ background: STATUS_COLOR[a.status]?.split(" ")[0] ?? "bg-white/10" }}>{a.businessName || a.customerName || "…"}</div>)}
          </div>
        ); })}
      </div>
    </div>
  );
}

export default function AdminConcierge() {
  const qc = useQueryClient();
  const [tab, setTab] = useState<TabId>("overview");
  const { data, isLoading, isError } = useQuery({
    queryKey: ["concierge"],
    queryFn: () => apiFetch<{ requests: ConciergeRequest[]; notifications: { id: number; type: string }[] }>("/api/admin/concierge"),
    refetchInterval: 30_000,
  });

  const { data: availCfg } = useQuery({ queryKey: ["onboarding-availability-admin"], queryFn: () => apiFetch<{ adminTimezone: string }>("/api/admin/onboarding/availability") });
  const adminTz = availCfg?.adminTimezone ?? "America/Edmonton";
  const requests = data?.requests ?? [];
  const unread = (data?.notifications ?? []).filter(n => n.type === "onboarding_request").length;
  const active = requests.filter(r => !["completed", "cancelled"].includes(r.status)).length;

  return (
    <AdminLayout>
      <div className="p-6 md:p-8 space-y-6">
        <div className="flex items-center justify-between">
          <div>
            <h1 className="text-2xl font-black text-white tracking-tight flex items-center gap-2">
              Concierge & Onboarding
              {unread > 0 && <span className="text-[10px] font-black px-2 py-0.5 rounded-full bg-red-500 text-white">{unread}</span>}
            </h1>
            <p className="text-white/40 text-sm mt-0.5">Personal onboarding requests from Growth & Agency customers</p>
          </div>
          <button onClick={() => qc.invalidateQueries({ queryKey: ["concierge"] })}
            className="flex items-center gap-1.5 text-xs text-white/40 hover:text-white border border-white/10 hover:border-white/25 px-3 py-1.5 rounded-lg">
            <RefreshCw className="h-3 w-3" /> Refresh
          </button>
        </div>

        <div className="flex gap-1 border-b border-white/10 pb-3 overflow-x-auto">
          {TAB_LIST.map(t => (
            <button key={t.id} onClick={() => setTab(t.id)}
              className={`px-4 py-2 rounded-lg text-sm font-semibold whitespace-nowrap ${tab === t.id ? "bg-white/10 text-white" : "text-white/40 hover:text-white"}`}>
              {t.label}
            </button>
          ))}
        </div>

        {tab === "overview" && (
          <>
            <CalendarStatus />
            <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
              <div className="p-4 rounded-2xl border border-white/8"><div className="text-2xl font-black text-white">{requests.filter(r => r.appointmentAt && new Date(r.appointmentAt).toDateString() === new Date().toDateString() && r.status === "confirmed").length}</div><div className="text-xs text-white/40">Today's sessions</div></div>
              <div className="p-4 rounded-2xl border border-white/8"><div className="text-2xl font-black text-white">{active}</div><div className="text-xs text-white/40">Active</div></div>
              <div className="p-4 rounded-2xl border border-white/8"><div className="text-2xl font-black text-white">{requests.filter(r => r.status === "awaiting_confirmation").length}</div><div className="text-xs text-white/40">Pending confirmation</div></div>
              <div className="p-4 rounded-2xl border border-white/8"><div className="text-2xl font-black text-white">{unread}</div><div className="text-xs text-white/40">Unread requests</div></div>
            </div>
            {requests.length === 0
              ? <div className="py-16 text-center text-white/40 text-sm">No onboarding requests yet.</div>
              : <RequestRow req={requests[0]} adminTz={adminTz} />}
          </>
        )}

        {tab === "calendar" && <CalendarMonth requests={requests} />}

        {tab === "requests" && (
          <>
            {isLoading && <div className="flex items-center justify-center py-16 gap-3"><Loader2 className="w-5 h-5 animate-spin text-white/30" /><span className="text-white/30 text-sm">Loading...</span></div>}
            {isError && <div className="py-16 text-center text-white/40 text-sm">Failed to load concierge requests.</div>}
            {!isLoading && !isError && requests.length === 0 && (
              <div className="py-16 text-center rounded-2xl border border-white/8"><ConciergeBell className="w-12 h-12 text-white/10 mx-auto mb-3" /><div className="text-white/50 font-semibold">No onboarding requests yet</div><div className="text-white/30 text-sm mt-1">Growth & Agency onboarding requests will appear here.</div></div>
            )}
            {!isLoading && !isError && requests.length > 0 && (
              <div className="space-y-3">{requests.map(r => <RequestRow key={r.id} req={r} adminTz={adminTz} />)}</div>
            )}
          </>
        )}

        {tab === "availability" && <AvailabilityTab />}

        {tab === "settings" && <CalendarStatus />}
      </div>
    </AdminLayout>
  );
}
