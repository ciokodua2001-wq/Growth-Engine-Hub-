import { useState, useEffect, useMemo } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { ConciergeBell, Sparkles, X, Loader2, Send, ChevronLeft, ChevronRight, Check, Globe, Video } from "lucide-react";
import { useCurrentUser } from "@/hooks/use-current-user";

const DISMISS_KEY = "gf_concierge_dismissed";
const TOPICS = ["Workspace setup", "Campaign configuration", "AI agent training", "Reports & analytics", "Lead follow-up", "Integrations"];

interface ConciergeRequest {
  id: number; status: string; createdAt: string; businessName: string | null;
  preferredAvailability: string | null; appointmentAt: string | null; localRange?: string | null; meetLink: string | null;
  reference: string | null; timezone: string | null;
}
interface Project { id: number; name: string; }

async function apiFetch<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, { credentials: "include", ...init, headers: { "Content-Type": "application/json", ...(init?.headers ?? {}) } });
  if (!res.ok) { const j = await res.json().catch(() => ({})); throw new Error((j as { error?: string }).error || `${res.status}`); }
  return res.json() as Promise<T>;
}

function detectTz(): string {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"; } catch { return "UTC"; }
}
function allTzs(): string[] {
  try { return (Intl as unknown as { supportedValuesOf: (s: string) => string[] }).supportedValuesOf("timeZone"); }
  catch { return ["UTC", "America/Edmonton", "America/New_York", "Europe/London", "Asia/Lagos"]; }
}
function fmtTz(iso: string, tz: string): string {
  try { return new Date(iso).toLocaleString(undefined, { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZone: tz }); }
  catch { return iso; }
}

export default function ConciergeInvitation() {
  const { data: user } = useCurrentUser();
  const qc = useQueryClient();
  const [hidden, setHidden] = useState(false);
  const [open, setOpen] = useState(false);
  const [step, setStep] = useState(1);
  const [error, setError] = useState("");
  const [result, setResult] = useState<ConciergeRequest | null>(null);

  const plan = (user as { plan?: string } | null)?.plan;
  const eligible = plan === "growth" || plan === "agency";
  const email = (user as { email?: string | null } | null)?.email ?? "";
  const duration = plan === "agency" ? 45 : 30;

  const tzList = useMemo(() => allTzs(), []);
  const [tz, setTz] = useState(detectTz());
  const [tzSearch, setTzSearch] = useState("");
  const filteredTz = useMemo(() => {
    const q = tzSearch.trim().toLowerCase();
    return q ? tzList.filter(t => t.toLowerCase().includes(q)) : tzList;
  }, [tzList, tzSearch]);

  const [form, setForm] = useState({
    customerName: "", businessName: "", email: "", website: "", projectId: "" as string,
    categories: [] as string[], comments: "",
  });
  const [view, setView] = useState(() => { const d = new Date(); return new Date(d.getFullYear(), d.getMonth(), 1); });
  const [selectedDate, setSelectedDate] = useState<string>("");
  const [selectedSlot, setSelectedSlot] = useState<string>("");
  const [selectedSlotLabel, setSelectedSlotLabel] = useState<string>("");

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
  const { data: projects } = useQuery({
    queryKey: ["my-projects"],
    queryFn: () => apiFetch<Project[]>("/api/projects"),
    enabled: eligible && open,
  });
  useEffect(() => { setSelectedSlot(""); setSelectedSlotLabel(""); }, [tz]);
  const { data: slotData, isFetching: slotsLoading, error: slotsErr } = useQuery({
    queryKey: ["avail", selectedDate, duration, tz],
    queryFn: () => apiFetch<{ slots: { start: string; end: string; localTime: string; customerLocalTime: string }[]; reason?: string }>(`/api/concierge/availability?date=${selectedDate}&durationMinutes=${duration}&timezone=${encodeURIComponent(tz)}`),
    enabled: eligible && open && step === 2 && !!selectedDate,
  });

  const submit = useMutation({
    mutationFn: () => apiFetch<ConciergeRequest>("/api/concierge/request", {
      method: "POST",
      body: JSON.stringify({
        customerName: form.customerName || undefined,
        businessName: form.businessName || undefined,
        email: form.email || undefined,
        website: form.website || undefined,
        projectId: form.projectId ? Number(form.projectId) : undefined,
        timezone: tz,
        appointmentAt: selectedSlot || undefined,
        categories: form.categories.length ? form.categories : undefined,
        comments: form.comments || undefined,
      }),
    }),
    onSuccess: (req) => {
      setResult(req);
      setStep(4);
      setOpen(false);
      localStorage.setItem(DISMISS_KEY, "done");
      qc.invalidateQueries({ queryKey: ["concierge-mine"] });
    },
    onError: (e) => setError((e as Error).message),
  });

  if (!eligible || hidden) return null;
  const own = Array.isArray(history) ? history : (history?.requests ?? []);
  const active = own.find(r => !["completed", "cancelled"].includes(r.status));

  const openModal = () => { setOpen(true); setStep(1); setError(""); if (!form.customerName) setForm(f => ({ ...f, customerName: (user as { name?: string } | null)?.name ?? "", email })); };
  const canStep1 = form.customerName.trim() && form.businessName.trim() && email && tz;
  const canStep3 = form.categories.length > 0 && selectedSlot;

  const toggleTopic = (t: string) => setForm(f => ({ ...f, categories: f.categories.includes(t) ? f.categories.filter(x => x !== t) : f.categories.length < 3 ? [...f.categories, t] : f.categories }));

  const daysInMonth = new Date(view.getFullYear(), view.getMonth() + 1, 0).getDate();
  const firstDow = new Date(view.getFullYear(), view.getMonth(), 1).getDay();
  const todayStr = new Date().toISOString().slice(0, 10);

  return (
    <>
      {/* Invitation card */}
      <div className="rounded-2xl border p-5 mb-6" style={{ background: "rgba(0,230,118,0.03)", borderColor: "rgba(0,230,118,0.18)" }}>
        <div className="flex items-start justify-between">
          <div className="flex items-center gap-2">
            <ConciergeBell className="w-4 h-4" style={{ color: "#00E676" }} />
            <span className="font-bold text-sm text-white">Personal onboarding included with your plan</span>
          </div>
          <button onClick={() => setHidden(true)} className="text-white/30 hover:text-white"><X className="w-4 h-4" /></button>
        </div>
        <p className="text-white/50 text-sm mt-2">Book a {duration}-minute one-to-one session. We'll set up your GrowthForge workspace, campaigns and reports with you - or you can set it up yourself.</p>

        {active && (
          <div className="mt-3 rounded-xl border border-white/10 p-3 text-xs" style={{ background: "rgba(255,255,255,0.03)" }}>
            <div className="flex items-center gap-2 text-white/70">
              <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${active.status === "confirmed" ? "bg-emerald-500/15 text-emerald-400" : "bg-amber-500/15 text-amber-400"}`}>{active.status.replace("_", " ")}</span>
              {active.localRange && <span className="text-white/60">{active.localRange}</span>}
            </div>
            {active.meetLink && <a href={active.meetLink} target="_blank" rel="noreferrer" className="mt-2 inline-flex items-center gap-1.5 text-[#00E676] font-semibold"><Video className="h-3 w-3" /> Join Google Meet</a>}
          </div>
        )}

        <div className="flex flex-wrap gap-2 mt-4">
          <button onClick={openModal} className="flex items-center gap-1.5 px-4 py-2 rounded-lg text-xs font-bold text-black" style={{ background: "#00E676" }}>
            <Sparkles className="h-3 w-3" /> {active ? "Book another session" : "Request Personal Onboarding"}
          </button>
          <button onClick={() => { localStorage.setItem(DISMISS_KEY, "self"); setHidden(true); }} className="px-4 py-2 rounded-lg text-xs font-semibold border border-white/15 text-white/70 hover:text-white">
            Set Up Myself
          </button>
          <button onClick={() => { localStorage.setItem(DISMISS_KEY, String(Date.now())); setHidden(true); }} className="px-4 py-2 rounded-lg text-xs font-semibold text-white/40 hover:text-white">
            Remind Me Later
          </button>
        </div>
      </div>

      {/* Three-step booking modal */}
      {open && (
        <div className="fixed inset-0 z-50 overflow-y-auto" style={{ background: "rgba(0,0,0,0.7)" }}>
          <div className="min-h-full flex items-start justify-center p-3 sm:p-6">
            <div className="w-full max-w-2xl rounded-2xl border border-white/10 my-4" style={{ background: "#0c1210" }}>
              {/* Header + progress */}
              <div className="p-5 border-b border-white/10">
                <div className="flex items-center justify-between">
                  <div className="font-bold text-white flex items-center gap-2"><ConciergeBell className="h-4 w-4" style={{ color: "#00E676" }} /> Book your onboarding</div>
                  <button onClick={() => setOpen(false)} className="text-white/40 hover:text-white"><X className="h-4 w-4" /></button>
                </div>
                <div className="mt-4 flex items-center gap-2">
                  {["Your details", "Appointment", "Confirm"].map((label, i) => {
                    const n = i + 1; const done = step > n; const cur = step === n;
                    return (
                      <div key={label} className="flex items-center gap-2 flex-1">
                        <div className={`h-6 w-6 rounded-full flex items-center justify-center text-[10px] font-bold shrink-0 ${done ? "bg-[#00E676] text-black" : cur ? "bg-white/15 text-white" : "bg-white/5 text-white/30"}`}>{done ? <Check className="h-3 w-3" /> : n}</div>
                        <span className={`text-xs hidden sm:inline ${cur ? "text-white" : "text-white/40"}`}>{label}</span>
                        {n < 3 && <div className="flex-1 h-px bg-white/10" />}
                      </div>
                    );
                  })}
                </div>
              </div>

              <div className="p-5 space-y-4">
                {/* STEP 1 */}
                {step === 1 && (
                  <>
                    <div className="grid sm:grid-cols-2 gap-3">
                      <label className="block"><span className="text-[11px] text-white/50 font-semibold">Full name</span>
                        <input value={form.customerName} onChange={e => setForm({ ...form, customerName: e.target.value })} className="mt-1 w-full px-3 py-2.5 rounded-lg text-sm text-white placeholder:text-white/25" style={{ background: "rgba(255,255,255,0.05)", border: "1px solid rgba(255,255,255,0.1)" }} placeholder="Your name" />
                      </label>
                      <label className="block"><span className="text-[11px] text-white/50 font-semibold">Business name</span>
                        <input value={form.businessName} onChange={e => setForm({ ...form, businessName: e.target.value })} className="mt-1 w-full px-3 py-2.5 rounded-lg text-sm text-white placeholder:text-white/25" style={{ background: "rgba(255,255,255,0.05)", border: "1px solid rgba(255,255,255,0.1)" }} placeholder="Company" />
                      </label>
                    </div>
                    <label className="block"><span className="text-[11px] text-white/50 font-semibold">Verified email</span>
                      <input value={form.email || email} readOnly className="mt-1 w-full px-3 py-2.5 rounded-lg text-sm text-white/60" style={{ background: "rgba(255,255,255,0.03)", border: "1px solid rgba(255,255,255,0.08)" }} />
                    </label>
                    <label className="block"><span className="text-[11px] text-white/50 font-semibold">Website (optional)</span>
                      <input value={form.website} onChange={e => setForm({ ...form, website: e.target.value })} className="mt-1 w-full px-3 py-2.5 rounded-lg text-sm text-white placeholder:text-white/25" style={{ background: "rgba(255,255,255,0.05)", border: "1px solid rgba(255,255,255,0.1)" }} placeholder="https://..." />
                    </label>
                    <label className="block"><span className="text-[11px] text-white/50 font-semibold">Project</span>
                      <select value={form.projectId} onChange={e => setForm({ ...form, projectId: e.target.value })} className="mt-1 w-full px-3 py-2.5 rounded-lg text-sm text-white" style={{ background: "rgba(255,255,255,0.05)", border: "1px solid rgba(255,255,255,0.1)" }}>
                        <option value="" className="text-black">All / not sure</option>
                        {(projects ?? []).map(p => <option key={p.id} value={p.id} className="text-black">{p.name}</option>)}
                      </select>
                    </label>
                    <label className="block"><span className="text-[11px] text-white/50 font-semibold">Time zone <span className="text-white/30">(detected: {detectTz()})</span></span>
                      <input value={tzSearch} onChange={e => setTzSearch(e.target.value)} className="mt-1 w-full px-3 py-2 rounded-lg text-xs text-white placeholder:text-white/25" style={{ background: "rgba(255,255,255,0.05)", border: "1px solid rgba(255,255,255,0.1)" }} placeholder="Search time zones..." />
                      <select value={tz} onChange={e => setTz(e.target.value)} className="mt-1 w-full px-3 py-2.5 rounded-lg text-sm text-white" style={{ background: "rgba(255,255,255,0.05)", border: "1px solid rgba(255,255,255,0.1)" }}>
                        {filteredTz.slice(0, 400).map(z => <option key={z} value={z} className="text-black">{z}</option>)}
                      </select>
                    </label>
                    <div className="flex items-center justify-between pt-2">
                      <span className="text-xs text-white/40">Session length: <span className="text-white/70 font-semibold">{duration} minutes</span> ({plan} plan)</span>
                      <button onClick={() => setStep(2)} disabled={!canStep1} className="flex items-center gap-1.5 px-4 py-2 rounded-lg text-sm font-bold text-black disabled:opacity-40" style={{ background: "#00E676" }}>Next <ChevronRight className="h-3.5 w-3.5" /></button>
                    </div>
                  </>
                )}

                {/* STEP 2 */}
                {step === 2 && (
                  <>
                    <div className="grid sm:grid-cols-2 gap-4">
                      <div className="rounded-xl border border-white/10 p-3">
                        <div className="flex items-center justify-between mb-2">
                          <button onClick={() => setView(new Date(view.getFullYear(), view.getMonth() - 1, 1))} className="text-white/50 hover:text-white"><ChevronLeft className="h-4 w-4" /></button>
                          <span className="text-xs font-bold text-white">{view.toLocaleString("en-US", { month: "long", year: "numeric" })}</span>
                          <button onClick={() => setView(new Date(view.getFullYear(), view.getMonth() + 1, 1))} className="text-white/50 hover:text-white"><ChevronRight className="h-4 w-4" /></button>
                        </div>
                        <div className="grid grid-cols-7 gap-1 text-center text-[10px] text-white/30 mb-1">{["S","M","T","W","T","F","S"].map((d, i) => <div key={i}>{d}</div>)}</div>
                        <div className="grid grid-cols-7 gap-1">
                          {[...Array(firstDow)].map((_, i) => <div key={"b" + i} />)}
                          {[...Array(daysInMonth)].map((_, i) => {
                            const day = i + 1;
                            const ds = `${view.getFullYear()}-${String(view.getMonth() + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
                            const past = ds < todayStr; const sel = ds === selectedDate;
                            return <button key={day} disabled={past} onClick={() => { setSelectedDate(ds); setSelectedSlot(""); }}
                              className={`h-8 rounded-lg text-xs ${past ? "text-white/15" : sel ? "bg-[#00E676] text-black font-bold" : "text-white/70 hover:bg-white/10"}`}>{day}</button>;
                          })}
                        </div>
                      </div>
                      <div className="rounded-xl border border-white/10 p-3 min-h-[180px]">
                        <div className="text-xs font-bold text-white mb-2 flex items-center gap-1.5"><Globe className="h-3 w-3" /> {selectedDate ? fmtTz(selectedDate + "T12:00:00Z", tz).split(",")[0] : "Pick a date"}</div>
                        {!selectedDate && <div className="text-xs text-white/40">Select a day to see available appointment times.</div>}
                        {selectedDate && slotsLoading && <div className="flex items-center gap-2 text-xs text-white/40"><Loader2 className="h-3 w-3 animate-spin" /> Checking availability...</div>}
                        {selectedDate && !slotsLoading && slotsErr && <div className="text-xs text-red-400">{(slotsErr as Error).message}</div>}
                        {selectedDate && !slotsLoading && slotData && (slotData.slots?.length ?? 0) === 0 && <div className="text-xs text-white/40">{slotData.reason || "No available times on this day."}</div>}
                        {selectedDate && !slotsLoading && slotData && (slotData.slots?.length ?? 0) > 0 && (
                          <div className="grid grid-cols-2 gap-1.5 max-h-44 overflow-y-auto pr-1">
                            {slotData.slots.map(s => (
                              <button key={s.start} onClick={() => { setSelectedSlot(s.start); setSelectedSlotLabel(s.customerLocalTime); }}
                                className={`px-2 py-1.5 rounded-lg text-xs ${selectedSlot === s.start ? "bg-[#00E676] text-black font-bold" : "bg-white/5 text-white/70 hover:bg-white/10"}`}>
                                {s.customerLocalTime}
                              </button>
                            ))}
                          </div>
                        )}
                      </div>
                    </div>
                    <div className="flex items-center justify-between pt-2">
                      <button onClick={() => setStep(1)} className="flex items-center gap-1 text-xs text-white/50 hover:text-white"><ChevronLeft className="h-3.5 w-3.5" /> Back</button>
                      <button onClick={() => setStep(3)} disabled={!selectedSlot} className="flex items-center gap-1.5 px-4 py-2 rounded-lg text-sm font-bold text-black disabled:opacity-40" style={{ background: "#00E676" }}>Next <ChevronRight className="h-3.5 w-3.5" /></button>
                    </div>
                  </>
                )}

                {/* STEP 3 */}
                {step === 3 && (
                  <>
                    <div>
                      <div className="text-xs font-bold text-white mb-2">What should we cover? <span className="text-white/40 font-normal">(up to 3)</span></div>
                      <div className="flex flex-wrap gap-2">
                        {TOPICS.map(t => { const on = form.categories.includes(t); return (
                          <button key={t} onClick={() => toggleTopic(t)} className={`px-3 py-1.5 rounded-lg text-xs ${on ? "bg-[#00E676] text-black font-bold" : "bg-white/5 text-white/60 hover:bg-white/10"}`}>{t}</button>
                        ); })}
                      </div>
                    </div>
                    <label className="block"><span className="text-[11px] text-white/50 font-semibold">Notes (optional)</span>
                      <textarea value={form.comments} onChange={e => setForm({ ...form, comments: e.target.value })} rows={2} className="mt-1 w-full px-3 py-2.5 rounded-lg text-sm text-white placeholder:text-white/25 resize-none" style={{ background: "rgba(255,255,255,0.05)", border: "1px solid rgba(255,255,255,0.1)" }} placeholder="Anything we should know?" />
                    </label>
                    <div className="rounded-xl border border-white/10 p-3 text-sm space-y-1" style={{ background: "rgba(255,255,255,0.03)" }}>
                      <div className="flex justify-between"><span className="text-white/40">Name</span><span className="text-white/80">{form.customerName}</span></div>
                      <div className="flex justify-between"><span className="text-white/40">Business</span><span className="text-white/80">{form.businessName}</span></div>
                      <div className="flex justify-between"><span className="text-white/40">When</span><span className="text-white/80">{selectedSlotLabel || (selectedSlot ? fmtTz(selectedSlot, tz) : "—")}</span></div>
                      <div className="flex justify-between"><span className="text-white/40">Duration</span><span className="text-white/80">{duration} min</span></div>
                      <div className="flex justify-between"><span className="text-white/40">Time zone</span><span className="text-white/80">{tz}</span></div>
                    </div>
                    {error && <div className="text-xs text-red-400">{error}</div>}
                    <div className="flex items-center justify-between pt-2">
                      <button onClick={() => setStep(2)} className="flex items-center gap-1 text-xs text-white/50 hover:text-white"><ChevronLeft className="h-3.5 w-3.5" /> Back</button>
                      <button onClick={() => { setError(""); submit.mutate(); }} disabled={!canStep3 || submit.isPending} className="flex items-center gap-1.5 px-4 py-2 rounded-lg text-sm font-bold text-black disabled:opacity-40" style={{ background: "#00E676" }}>
                        {submit.isPending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Send className="h-3.5 w-3.5" />} Confirm booking
                      </button>
                    </div>
                  </>
                )}

                {/* STEP 4 - result */}
                {step === 4 && result && (
                  <div className="text-center py-4">
                    <div className="mx-auto w-12 h-12 rounded-full flex items-center justify-center mb-3" style={{ background: "rgba(0,230,118,0.15)" }}><Check className="h-6 w-6" style={{ color: "#00E676" }} /></div>
                    <div className="font-bold text-white">{{ confirmed: "Appointment confirmed", awaiting_confirmation: "Booking request received", action_required: "Scheduling pending", reschedule_requested: "New time proposed", cancelled: "Appointment cancelled", completed: "Session complete" }[result.status] ?? "Booking request received"}</div>
                    <p className="text-xs text-white/50 mt-1">
                      {result.status === "awaiting_confirmation" && `${result.localRange ?? (result.appointmentAt ? fmtTz(result.appointmentAt, tz) : "")} · awaiting confirmation`.trim()}
                      {result.status === "action_required" && "We're finalising a time for you — we'll be in touch with next steps."}
                      {result.status === "confirmed" && (result.localRange ?? (result.appointmentAt ? fmtTz(result.appointmentAt, tz) : ""))}
                      {!["awaiting_confirmation", "action_required", "confirmed"].includes(result.status) && (result.localRange ?? (result.appointmentAt ? fmtTz(result.appointmentAt, tz) : "We'll reach out to schedule."))}
                    </p>
                    {result.meetLink && <a href={result.meetLink} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1.5 mt-3 text-[#00E676] font-semibold text-sm"><Video className="h-4 w-4" /> Join Google Meet</a>}
                    <div className="mt-4"><button onClick={() => { setOpen(false); setStep(1); }} className="px-4 py-2 rounded-lg text-xs font-semibold border border-white/15 text-white/70 hover:text-white">Close</button></div>
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
