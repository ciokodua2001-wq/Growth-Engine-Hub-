import { useMemo, useState } from "react";
import { useParams } from "wouter";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { useListSocialPosts, useListEmails, useListCampaigns, useListAssets, getListSocialPostsQueryKey, getListEmailsQueryKey, getListCampaignsQueryKey, getListAssetsQueryKey } from "@workspace/api-client-react";
import type { SocialPost, EmailCampaign, Campaign, Asset } from "@workspace/api-client-react";
import {
  ChevronLeft, ChevronRight, CalendarDays, Share2, Mail, Loader2, Plus, Sparkles,
  Trash2, CheckCircle2, Video, Image as ImageIcon, Target, Pencil, X,
} from "lucide-react";

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

interface CalendarActivity {
  id: number;
  projectId: number;
  title: string;
  description: string | null;
  type: string;
  status: string;
  scheduledAt: string | null;
  campaignId: number | null;
  assetId: number | null;
  sourceModule: string | null;
  sourceId: number | null;
  createdAt: string;
  updatedAt: string;
}

const STATUS_META: Record<string, { label: string; cls: string }> = {
  planned:   { label: "Planned",   cls: "bg-sky-500/15 text-sky-400 border-sky-500/25" },
  draft:     { label: "Draft",     cls: "bg-zinc-500/15 text-zinc-300 border-zinc-500/25" },
  ready:     { label: "Ready",     cls: "bg-emerald-500/15 text-emerald-400 border-emerald-500/25" },
  scheduled: { label: "Scheduled", cls: "bg-violet-500/15 text-violet-400 border-violet-500/25" },
  published: { label: "Published", cls: "bg-green-500/15 text-green-400 border-green-500/25" },
  failed:    { label: "Failed",    cls: "bg-red-500/15 text-red-400 border-red-500/25" },
};

const TYPE_META: Record<string, { label: string; icon: React.ComponentType<{ className?: string }>; cls: string }> = {
  social:   { label: "Social",   icon: Share2,  cls: "text-primary" },
  email:    { label: "Email",    icon: Mail,    cls: "text-cyan-400" },
  video:    { label: "Video",    icon: Video,   cls: "text-violet-400" },
  image:    { label: "Image",    icon: ImageIcon, cls: "text-cyan-400" },
  campaign: { label: "Campaign", icon: Target,  cls: "text-orange-400" },
  other:    { label: "Other",    icon: CalendarDays, cls: "text-muted-foreground" },
};

const platformColors: Record<string, string> = {
  facebook:  "bg-blue-500/15 text-blue-400 border-blue-500/20",
  instagram: "bg-pink-500/15 text-pink-400 border-pink-500/20",
  linkedin:  "bg-sky-500/15 text-sky-400 border-sky-500/20",
  x:         "bg-zinc-500/15 text-zinc-300 border-zinc-500/20",
  tiktok:    "bg-purple-500/15 text-purple-400 border-purple-500/20",
};

type ScheduledPost = SocialPost & { scheduledAt?: string | null };
type ScheduledEmail = EmailCampaign & { scheduledAt?: string | null };

function buildMonthGrid(year: number, month: number): (Date | null)[][] {
  const firstDay = new Date(year, month, 1);
  const lastDay = new Date(year, month + 1, 0);
  const weeks: (Date | null)[][] = [];
  let week: (Date | null)[] = Array.from({ length: firstDay.getDay() }, () => null);
  for (let d = 1; d <= lastDay.getDate(); d++) {
    week.push(new Date(year, month, d));
    if (week.length === 7) { weeks.push(week); week = []; }
  }
  if (week.length > 0) {
    while (week.length < 7) week.push(null);
    weeks.push(week);
  }
  return weeks;
}

function dateKey(d: Date) { return d.toISOString().split("T")[0]!; }
function dateInputValue(d: Date) {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export default function ProjectCalendar() {
  const params = useParams<{ projectId: string }>();
  const projectId = parseInt(params.projectId, 10);
  const qc = useQueryClient();
  const now = new Date();
  const [year, setYear] = useState(now.getFullYear());
  const [month, setMonth] = useState(now.getMonth());
  const [showForm, setShowForm] = useState(false);
  const [planBusy, setPlanBusy] = useState<null | "week" | "month">(null);

  const { data: socialPosts, isLoading: postsLoading } = useListSocialPosts(projectId, { query: { queryKey: getListSocialPostsQueryKey(projectId), enabled: !!projectId } });
  const { data: emails, isLoading: emailsLoading } = useListEmails(projectId, { query: { queryKey: getListEmailsQueryKey(projectId), enabled: !!projectId } });

  const { data: activities, isLoading: activitiesLoading, isError: activitiesError, refetch: refetchActivities } = useQuery<CalendarActivity[]>({
    queryKey: ["calendar-activities", projectId],
    queryFn: async () => {
      const res = await fetch(`/api/projects/${projectId}/calendar/activities`);
      if (!res.ok) throw new Error("Failed to load activities");
      return res.json();
    },
    enabled: !!projectId,
  });

  const { data: campaigns } = useListCampaigns(projectId, { query: { queryKey: getListCampaignsQueryKey(projectId), enabled: !!projectId } });
  const { data: assets } = useListAssets(projectId, { query: { queryKey: getListAssetsQueryKey(projectId), enabled: !!projectId } });

  const invalidate = () => qc.invalidateQueries({ queryKey: ["calendar-activities", projectId] });

  const createActivity = useMutation({
    mutationFn: async (body: Record<string, unknown>) => {
      const res = await fetch(`/api/projects/${projectId}/calendar/activities`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
      });
      if (!res.ok) { const b = await res.json().catch(() => ({})); throw new Error((b as { error?: string }).error || "Failed to create"); }
      return res.json();
    },
    onSuccess: () => { setShowForm(false); invalidate(); },
  });

  const updateActivity = useMutation({
    mutationFn: async ({ id, body }: { id: number; body: Record<string, unknown> }) => {
      const res = await fetch(`/api/projects/${projectId}/calendar/activities/${id}`, {
        method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
      });
      if (!res.ok) { const b = await res.json().catch(() => ({})); throw new Error((b as { error?: string }).error || "Failed to update"); }
      return res.json();
    },
    onSuccess: () => invalidate(),
  });

  const deleteActivity = useMutation({
    mutationFn: async (id: number) => {
      const res = await fetch(`/api/projects/${projectId}/calendar/activities/${id}`, { method: "DELETE" });
      if (!res.ok) throw new Error("Failed to delete");
    },
    onSuccess: () => invalidate(),
  });

  const generatePlan = useMutation({
    mutationFn: async (horizon: "week" | "month") => {
      const res = await fetch(`/api/projects/${projectId}/calendar/plan`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ horizon }),
      });
      if (!res.ok) { const b = await res.json().catch(() => ({})); throw new Error((b as { error?: string }).error || "Planning failed"); }
      return res.json();
    },
    onSuccess: () => invalidate(),
    onSettled: () => setPlanBusy(null),
  });

  const scheduledPosts = ((socialPosts ?? []) as ScheduledPost[]).filter(p => !!p.scheduledAt);
  const scheduledEmails = ((emails ?? []) as ScheduledEmail[]).filter(e => !!e.scheduledAt);
  const planned = activities ?? [];

  const isLoading = postsLoading || emailsLoading || activitiesLoading;

  const weeks = useMemo(() => buildMonthGrid(year, month), [year, month]);
  const todayKey = dateKey(now);

  const prevMonth = () => { if (month === 0) { setYear(y => y - 1); setMonth(11); } else setMonth(m => m - 1); };
  const nextMonth = () => { if (month === 11) { setYear(y => y + 1); setMonth(0); } else setMonth(m => m + 1); };

  const activitiesForDay = (key: string) => planned.filter(a => a.scheduledAt?.slice(0, 10) === key);

  const upcoming = useMemo(() => {
    return planned
      .filter(a => a.scheduledAt)
      .sort((a, b) => new Date(a.scheduledAt!).getTime() - new Date(b.scheduledAt!).getTime())
      .slice(0, 12);
  }, [planned]);

  const totalItems = scheduledPosts.length + scheduledEmails.length + planned.length;

  return (
    <div className="p-4 sm:p-6 md:p-8 w-full">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-4 mb-6">
        <div>
          <h1 className="text-3xl font-black tracking-tight">Content Calendar</h1>
          <p className="text-muted-foreground mt-1">
            {isLoading ? "Loading..." : `${totalItems} item${totalItems !== 1 ? "s" : ""} planned or scheduled`}
          </p>
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          <div className="flex items-center gap-2 mr-2">
            <button onClick={prevMonth} className="p-2 rounded-xl hover:bg-secondary text-muted-foreground hover:text-foreground transition-colors">
              <ChevronLeft className="h-4 w-4" />
            </button>
            <span className="text-sm font-bold min-w-[150px] text-center">{MONTHS[month]} {year}</span>
            <button onClick={nextMonth} className="p-2 rounded-xl hover:bg-secondary text-muted-foreground hover:text-foreground transition-colors">
              <ChevronRight className="h-4 w-4" />
            </button>
          </div>
          <button
            onClick={() => { setPlanBusy("week"); generatePlan.mutate("week"); }}
            disabled={planBusy !== null}
            className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl border border-white/10 text-xs font-semibold hover:border-white/20 transition-colors disabled:opacity-50"
          >
            {planBusy === "week" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Sparkles className="h-3.5 w-3.5 text-primary" />}
            AI Plan Week
          </button>
          <button
            onClick={() => { setPlanBusy("month"); generatePlan.mutate("month"); }}
            disabled={planBusy !== null}
            className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl border border-white/10 text-xs font-semibold hover:border-white/20 transition-colors disabled:opacity-50"
          >
            {planBusy === "month" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Sparkles className="h-3.5 w-3.5 text-primary" />}
            AI Plan Month
          </button>
          <button
            onClick={() => setShowForm(s => !s)}
            className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-primary text-primary-foreground text-xs font-bold hover:bg-primary/90 transition-colors"
          >
            {showForm ? <X className="h-3.5 w-3.5" /> : <Plus className="h-3.5 w-3.5" />}
            {showForm ? "Cancel" : "New Activity"}
          </button>
        </div>
      </div>

      {/* Error banner */}
      {generatePlan.isError && (
        <div className="mb-5 p-3 rounded-xl bg-red-500/10 border border-red-500/25 text-red-400 text-xs">
          {(generatePlan.error as Error).message}
        </div>
      )}

      {/* New activity form */}
      {showForm && (
        <ActivityForm
          onCancel={() => setShowForm(false)}
          onSubmit={(body) => createActivity.mutate(body)}
          campaigns={campaigns ?? []}
          assets={assets ?? []}
          submitting={createActivity.isPending}
        />
      )}

      {/* Legend */}
      <div className="flex items-center gap-5 mb-5 flex-wrap">
        <Legend dot="bg-primary" label="Social post" />
        <Legend dot="bg-cyan-400" label="Email" />
        <Legend dot="bg-white/40" label="Planned activity" />
      </div>

      {isLoading ? (
        <div className="flex items-center justify-center py-32"><Loader2 className="h-8 w-8 animate-spin text-primary" /></div>
      ) : (
        <>
          {/* Calendar grid */}
          <div className="rounded-2xl border border-border overflow-hidden">
            <div className="grid grid-cols-7 bg-secondary/40 border-b border-border">
              {DAYS.map(d => (
                <div key={d} className="text-center text-[11px] font-bold text-muted-foreground py-2.5 tracking-wider">{d}</div>
              ))}
            </div>
            {weeks.map((week, wi) => (
              <div key={wi} className={`grid grid-cols-7 ${wi < weeks.length - 1 ? "border-b border-border" : ""}`}>
                {week.map((date, di) => {
                  const isToday = date ? dateKey(date) === todayKey : false;
                  const key = date ? dateKey(date) : "";
                  const posts = date ? scheduledPosts.filter(p => p.scheduledAt!.slice(0, 10) === key) : [];
                  const mails = date ? scheduledEmails.filter(e => e.scheduledAt!.slice(0, 10) === key) : [];
                  const acts = date ? activitiesForDay(key) : [];
                  const total = posts.length + mails.length + acts.length;
                  return (
                    <div key={di} className={`min-h-[96px] p-1.5 ${di < 6 ? "border-r border-border" : ""} ${!date ? "bg-secondary/10" : "bg-card"} transition-colors`}>
                      {date && (
                        <>
                          <div className={`text-[11px] font-bold w-6 h-6 flex items-center justify-center rounded-full mb-1.5 ${isToday ? "bg-primary text-primary-foreground" : "text-muted-foreground"}`}>
                            {date.getDate()}
                          </div>
                          <div className="space-y-0.5">
                            {posts.slice(0, 2).map(p => (
                              <div key={`p-${p.id}`} className={`flex items-center gap-1 px-1.5 py-0.5 rounded border text-[10px] ${platformColors[p.platform.toLowerCase()] ?? "bg-primary/15 text-primary border-primary/20"}`}>
                                <Share2 className="h-2.5 w-2.5 shrink-0" /><span className="truncate">{p.platform}</span>
                              </div>
                            ))}
                            {mails.slice(0, 2).map(e => (
                              <div key={`e-${e.id}`} className="flex items-center gap-1 px-1.5 py-0.5 rounded border text-[10px] bg-cyan-500/10 text-cyan-400 border-cyan-500/20">
                                <Mail className="h-2.5 w-2.5 shrink-0" /><span className="truncate">{e.subject}</span>
                              </div>
                            ))}
                            {acts.slice(0, 2).map(a => (
                              <div key={`a-${a.id}`} className="flex items-center gap-1 px-1.5 py-0.5 rounded border text-[10px] bg-white/5 border-white/10 text-muted-foreground">
                                <span className={`h-1.5 w-1.5 rounded-full shrink-0 ${STATUS_META[a.status]?.cls.split(" ")[0] ?? "bg-white/40"}`} />
                                <span className="truncate">{a.title}</span>
                              </div>
                            ))}
                            {total > 3 && <div className="text-[9px] text-muted-foreground px-1">+{total - 3} more</div>}
                          </div>
                        </>
                      )}
                    </div>
                  );
                })}
              </div>
            ))}
          </div>

          {/* Planned activities list */}
          <div className="mt-8">
            <h2 className="text-base font-black mb-4">Planned Activities</h2>
            {activitiesError ? (
              <div className="rounded-xl border border-border p-8 text-center">
                <p className="text-sm text-muted-foreground mb-3">Couldn't load planned activities.</p>
                <button onClick={() => refetchActivities()} className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-primary text-primary-foreground text-sm font-bold hover:bg-primary/90">
                  <Loader2 className="h-4 w-4" /> Retry
                </button>
              </div>
            ) : planned.length === 0 ? (
              <div className="rounded-xl border border-dashed border-border p-8 text-center">
                <p className="text-sm text-muted-foreground">
                  No planned activities yet. Add one manually or use AI Plan to generate a week or month of ideas.
                </p>
              </div>
            ) : (
              <div className="space-y-2">
                {upcoming.map(a => {
                  const typeMeta = TYPE_META[a.type] ?? TYPE_META.other;
                  const statusMeta = STATUS_META[a.status] ?? STATUS_META.planned;
                  const Icon = typeMeta.icon;
                  return (
                    <div key={a.id} className="p-3 rounded-xl bg-card border border-border">
                      <div className="flex items-center gap-3">
                        <div className={`w-9 h-9 rounded-lg flex items-center justify-center shrink-0 bg-secondary ${typeMeta.cls}`}>
                          <Icon className="h-4 w-4" />
                        </div>
                        <div className="flex-1 min-w-0">
                          <p className="text-xs font-bold truncate">{a.title}</p>
                          {a.description && <p className="text-[11px] text-muted-foreground truncate">{a.description}</p>}
                        </div>
                        <span className={`text-[10px] font-bold px-2 py-0.5 rounded border ${statusMeta.cls}`}>{statusMeta.label}</span>
                        <button
                          onClick={() => deleteActivity.mutate(a.id)}
                          title="Delete"
                          className="p-1.5 rounded-lg hover:bg-red-500/10 text-red-400 transition-colors"
                        >
                          <Trash2 className="h-4 w-4" />
                        </button>
                      </div>
                      <div className="flex items-center gap-2 mt-2.5 pt-2.5 border-t border-border flex-wrap">
                        <label className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
                          <span className="shrink-0">Date</span>
                          <input
                            type="date"
                            value={a.scheduledAt ? a.scheduledAt.slice(0, 10) : ""}
                            onChange={(e) => {
                              const v = e.target.value;
                              updateActivity.mutate({ id: a.id, body: { scheduledAt: v ? new Date(`${v}T09:00:00`).toISOString() : null } });
                            }}
                            className="text-[11px] py-1 px-2 rounded-lg bg-white/4 border border-white/10 text-foreground focus:outline-none"
                          />
                        </label>
                        <label className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
                          <span className="shrink-0">Campaign</span>
                          <select
                            value={a.campaignId ?? ""}
                            onChange={(e) => updateActivity.mutate({ id: a.id, body: { campaignId: e.target.value ? Number(e.target.value) : null } })}
                            className="text-[11px] py-1 px-2 rounded-lg bg-white/4 border border-white/10 text-foreground focus:outline-none max-w-[150px]"
                          >
                            <option value="">None</option>
                            {(campaigns ?? []).map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
                          </select>
                        </label>
                        <label className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
                          <span className="shrink-0">Asset</span>
                          <select
                            value={a.assetId ?? ""}
                            onChange={(e) => updateActivity.mutate({ id: a.id, body: { assetId: e.target.value ? Number(e.target.value) : null } })}
                            className="text-[11px] py-1 px-2 rounded-lg bg-white/4 border border-white/10 text-foreground focus:outline-none max-w-[150px]"
                          >
                            <option value="">None</option>
                            {(assets ?? []).map(x => <option key={x.id} value={x.id}>{x.name}</option>)}
                          </select>
                        </label>
                        <div className="ml-auto flex items-center gap-2">
                          <select
                            value={a.status}
                            onChange={(e) => updateActivity.mutate({ id: a.id, body: { status: e.target.value } })}
                            className="text-[11px] py-1 px-2 rounded-lg bg-white/4 border border-white/10 text-muted-foreground focus:outline-none"
                          >
                            {["planned", "draft", "ready", "scheduled"].map(s => (
                              <option key={s} value={s}>{STATUS_META[s].label}</option>
                            ))}
                          </select>
                          {a.status !== "published" && (
                            <button
                              onClick={() => updateActivity.mutate({ id: a.id, body: { status: "published", publishConfirmed: true } })}
                              title="Mark as published (manual confirmation)"
                              className="p-1.5 rounded-lg hover:bg-emerald-500/10 text-emerald-400 transition-colors"
                            >
                              <CheckCircle2 className="h-4 w-4" />
                            </button>
                          )}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
}

function Legend({ dot, label }: { dot: string; label: string }) {
  return (
    <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
      <span className={`h-2 w-2 rounded-full ${dot}`} />
      <span>{label}</span>
    </div>
  );
}

function ActivityForm({
  onCancel, onSubmit, campaigns, assets, submitting,
}: {
  onCancel: () => void;
  onSubmit: (body: Record<string, unknown>) => void;
  campaigns: Campaign[];
  assets: Asset[];
  submitting: boolean;
}) {
  const [title, setTitle] = useState("");
  const [type, setType] = useState("social");
  const [date, setDate] = useState(dateInputValue(new Date()));
  const [description, setDescription] = useState("");
  const [campaignId, setCampaignId] = useState<string>("");
  const [assetId, setAssetId] = useState<string>("");

  const submit = () => {
    if (!title.trim()) return;
    const scheduledAt = date ? new Date(`${date}T09:00:00`) : null;
    onSubmit({
      title: title.trim(),
      type,
      description: description.trim() || undefined,
      scheduledAt: scheduledAt ? scheduledAt.toISOString() : undefined,
      status: "planned",
      campaignId: campaignId ? Number(campaignId) : undefined,
      assetId: assetId ? Number(assetId) : undefined,
    });
  };

  return (
    <div className="mb-5 p-4 rounded-2xl border border-border bg-card">
      <div className="flex items-center gap-2 mb-4">
        <Pencil className="h-4 w-4 text-primary" />
        <h3 className="text-sm font-bold">New Activity</h3>
      </div>
      <div className="grid sm:grid-cols-2 gap-3">
        <div className="sm:col-span-2">
          <label className="text-[11px] font-semibold text-white/50 uppercase tracking-wider block mb-1">Title</label>
          <input
            value={title}
            onChange={e => setTitle(e.target.value)}
            placeholder="e.g. Launch spring promo campaign"
            className="w-full px-3 py-2 rounded-lg bg-white/4 border border-white/10 text-sm focus:outline-none focus:border-primary/40"
          />
        </div>
        <div>
          <label className="text-[11px] font-semibold text-white/50 uppercase tracking-wider block mb-1">Type</label>
          <select value={type} onChange={e => setType(e.target.value)} className="w-full px-3 py-2 rounded-lg bg-white/4 border border-white/10 text-sm focus:outline-none">
            {Object.entries(TYPE_META).map(([k, v]) => <option key={k} value={k}>{v.label}</option>)}
          </select>
        </div>
        <div>
          <label className="text-[11px] font-semibold text-white/50 uppercase tracking-wider block mb-1">Date</label>
          <input type="date" value={date} onChange={e => setDate(e.target.value)} className="w-full px-3 py-2 rounded-lg bg-white/4 border border-white/10 text-sm focus:outline-none" />
        </div>
        <div>
          <label className="text-[11px] font-semibold text-white/50 uppercase tracking-wider block mb-1">Campaign (optional)</label>
          <select value={campaignId} onChange={e => setCampaignId(e.target.value)} className="w-full px-3 py-2 rounded-lg bg-white/4 border border-white/10 text-sm focus:outline-none">
            <option value="">No campaign</option>
            {campaigns.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
        </div>
        <div>
          <label className="text-[11px] font-semibold text-white/50 uppercase tracking-wider block mb-1">Asset (optional)</label>
          <select value={assetId} onChange={e => setAssetId(e.target.value)} className="w-full px-3 py-2 rounded-lg bg-white/4 border border-white/10 text-sm focus:outline-none">
            <option value="">No asset</option>
            {assets.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}
          </select>
        </div>
        <div className="sm:col-span-2">
          <label className="text-[11px] font-semibold text-white/50 uppercase tracking-wider block mb-1">Description (optional)</label>
          <textarea value={description} onChange={e => setDescription(e.target.value)} rows={2} className="w-full px-3 py-2 rounded-lg bg-white/4 border border-white/10 text-sm resize-none focus:outline-none focus:border-primary/40" />
        </div>
      </div>
      <div className="flex items-center gap-2 mt-4">
        <button onClick={submit} disabled={submitting || !title.trim()} className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-primary text-primary-foreground text-sm font-bold hover:bg-primary/90 disabled:opacity-50">
          {submitting ? <Loader2 className="h-4 w-4 animate-spin" /> : <Plus className="h-4 w-4" />}
          Add Activity
        </button>
        <button onClick={onCancel} className="px-4 py-2 rounded-xl border border-white/10 text-sm font-semibold hover:border-white/20">Cancel</button>
      </div>
    </div>
  );
}
