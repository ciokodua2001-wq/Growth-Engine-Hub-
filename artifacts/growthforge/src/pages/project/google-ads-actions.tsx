import { useEffect, useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Loader2, X, Send, Pause, Play, History, DollarSign, CheckCircle2, AlertCircle, ShieldCheck } from "lucide-react";
import { useToast } from "@/hooks/use-toast";
import type { Campaign } from "@workspace/api-client-react";

export type GoogleCampaign = Campaign & { source?: string; externalId?: string | null };

interface AdPlatformAction {
  id: number;
  actionType: string;
  campaignId: string | null;
  beforeState: string | null;
  afterState: string | null;
  status: string;
  errorMessage: string | null;
  createdAt: string;
}

// ── Publish / Validate Modal ──────────────────────────────────────────────────

export function PublishGoogleAdsModal({ projectId, isConnected, onClose, onPublished, initial }: {
  projectId: number;
  isConnected: boolean;
  onClose: () => void;
  onPublished: () => void;
  initial?: { name?: string; budget?: string | number; finalUrl?: string; headline?: string; description?: string };
}) {
  const { toast } = useToast();
  const [name, setName] = useState(initial?.name ?? "");
  const [budget, setBudget] = useState(initial?.budget != null ? String(initial.budget) : "");
  const [finalUrl, setFinalUrl] = useState(initial?.finalUrl ?? "");
  const [headline, setHeadline] = useState(initial?.headline ?? "");
  const [description, setDescription] = useState(initial?.description ?? "");

  const submitMutation = useMutation({
    mutationFn: async (validateOnly: boolean) => {
      const r = await fetch(`/api/projects/${projectId}/google-ads/campaigns`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name,
          budgetAmount: Number(budget),
          finalUrl,
          headline,
          description,
          status: "PAUSED",
          validateOnly,
        }),
      });
      const d = await r.json() as { error?: string; message?: string; dryRun?: boolean };
      if (!r.ok) throw new Error(d.error ?? "Action failed");
      return d;
    },
    onSuccess: (d, validateOnly) => {
      if (validateOnly) {
        toast({
          title: "Dry-Run Validation Passed!",
          description: d.message ?? "Payload structure, character limits, and budget passed validation.",
        });
      } else {
        toast({
          title: "Campaign Created",
          description: d.message ?? `Created "${name}" (paused).`,
        });
        onPublished();
        onClose();
      }
    },
    onError: (err) => toast({ title: "Validation failed", description: String(err), variant: "destructive" }),
  });

  const refineMutation = useMutation({
    mutationFn: async () => {
      const r = await fetch(`/api/projects/${projectId}/ads/platform-copy`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ platform: "google", context: name }),
      });
      const d = await r.json() as { error?: string; headline?: string; description?: string };
      if (!r.ok) throw new Error(d.error ?? "Could not generate ad copy");
      return d;
    },
    onSuccess: (d) => {
      if (d.headline) setHeadline(d.headline);
      if (d.description) setDescription(d.description);
    },
    onError: (err) => toast({ title: "Could not auto-fit copy", description: String(err), variant: "destructive" }),
  });

  // Auto-fit once when opened from the AI-built campaign handoff, so the client
  // gets complete, limit-ready copy instead of a word-truncated headline.
  useEffect(() => {
    if (initial?.headline || initial?.description) refineMutation.mutate();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const canSubmit = name.trim() && Number(budget) > 0 && finalUrl.trim() && headline.trim() && description.trim();

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm" onClick={onClose}>
      <div className="w-full max-w-lg p-6 rounded-2xl bg-card border border-border" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center justify-between mb-1">
          <h3 className="font-bold text-lg">Google Ads Campaign Publisher</h3>
          <button onClick={onClose} className="text-muted-foreground hover:text-white transition-colors"><X className="h-5 w-5" /></button>
        </div>

        {!isConnected ? (
          <div className="mb-4 p-3 rounded-xl bg-yellow-500/10 border border-yellow-500/20 text-xs text-yellow-300 flex items-start gap-2">
            <AlertCircle className="h-4 w-4 shrink-0 mt-0.5" />
            <div>
              <strong>Account not connected yet.</strong> You can run <strong>Validate (Dry Run)</strong> to test your campaign payload structure, character limits, and budget rules before connecting Google Ads.
            </div>
          </div>
        ) : (
          <p className="text-xs text-muted-foreground mb-4">
            Creates a Search campaign (budget → campaign → ad group → responsive search ad). Live creation defaults to <strong className="text-yellow-400">paused</strong> until you hit Resume.
          </p>
        )}

        <div className="space-y-3">
          <Field label="Campaign name">
            <input value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Summer Sale - Search" className={inputCls} />
          </Field>
          <Field label="Daily budget (USD)">
            <input value={budget} onChange={(e) => setBudget(e.target.value)} placeholder="10.00" inputMode="decimal" className={inputCls} />
          </Field>
          <Field label="Landing page URL">
            <input value={finalUrl} onChange={(e) => setFinalUrl(e.target.value)} placeholder="https://example.com" className={inputCls} />
          </Field>
          <div className="flex items-center justify-end -mt-1">
            <button
              type="button"
              onClick={() => refineMutation.mutate()}
              disabled={refineMutation.isPending}
              className="flex items-center gap-1 text-xs font-semibold text-primary hover:underline disabled:opacity-50"
            >
              {refineMutation.isPending ? <Loader2 className="h-3 w-3 animate-spin" /> : <span>✨</span>} Auto-fit copy to limits
            </button>
          </div>
          <Field label={`Headline (${headline.length}/30)`}>
            <input value={headline} onChange={(e) => setHeadline(e.target.value)} placeholder="30 characters max" maxLength={30} className={inputCls} />
          </Field>
          <Field label={`Description (${description.length}/90)`}>
            <textarea value={description} onChange={(e) => setDescription(e.target.value)} placeholder="90 characters max" maxLength={90} rows={2} className={inputCls} />
          </Field>
        </div>

        <div className="mt-5 flex items-center gap-3">
          <button
            type="button"
            onClick={() => submitMutation.mutate(true)}
            disabled={submitMutation.isPending || !canSubmit}
            className="flex-1 flex items-center justify-center gap-2 bg-secondary hover:bg-secondary/80 border border-border text-foreground font-bold py-3 rounded-xl transition-colors disabled:opacity-40 text-sm"
          >
            {submitMutation.isPending && submitMutation.variables === true ? <Loader2 className="h-4 w-4 animate-spin" /> : <ShieldCheck className="h-4 w-4 text-emerald-400" />}
            Validate (Dry Run)
          </button>

          <button
            type="button"
            onClick={() => submitMutation.mutate(false)}
            disabled={submitMutation.isPending || !canSubmit || !isConnected}
            className="flex-1 flex items-center justify-center gap-2 bg-[#4285F4] hover:bg-[#4285F4]/90 disabled:opacity-40 text-white font-bold py-3 rounded-xl transition-colors text-sm"
          >
            {submitMutation.isPending && submitMutation.variables === false ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />}
            Publish Live
          </button>
        </div>
      </div>
    </div>
  );
}

// ── Audit history ──────────────────────────────────────────────────────────────

export function AuditHistoryModal({ projectId, onClose }: { projectId: number; onClose: () => void }) {
  const actionsQuery = useQuery({
    queryKey: ["google-ads-actions", projectId],
    queryFn: async () => {
      const r = await fetch(`/api/projects/${projectId}/google-ads/actions`, { credentials: "include" });
      if (!r.ok) throw new Error("Failed to load activity");
      return (await r.json()) as { actions: AdPlatformAction[] };
    },
  });

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm" onClick={onClose}>
      <div className="w-full max-w-2xl p-6 rounded-2xl bg-card border border-border max-h-[85vh] flex flex-col" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center justify-between mb-4">
          <div className="flex items-center gap-2">
            <History className="h-5 w-5 text-primary" />
            <h3 className="font-bold text-lg">Google Ads Audit Log</h3>
          </div>
          <button onClick={onClose} className="text-muted-foreground hover:text-white transition-colors"><X className="h-5 w-5" /></button>
        </div>

        {actionsQuery.isLoading ? (
          <div className="flex items-center justify-center py-16"><Loader2 className="h-6 w-6 animate-spin text-primary" /></div>
        ) : actionsQuery.isError ? (
          <p className="text-sm text-red-400">Could not load activity history.</p>
        ) : (actionsQuery.data?.actions?.length ?? 0) === 0 ? (
          <p className="text-sm text-muted-foreground py-10 text-center">No Google Ads actions yet. Use Validate (Dry Run) or Publish to test campaign actions.</p>
        ) : (
          <div className="overflow-y-auto -mr-2 pr-2">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-xs text-muted-foreground border-b border-border">
                  <th className="py-2 font-medium">Time</th>
                  <th className="py-2 font-medium">Action</th>
                  <th className="py-2 font-medium">Result</th>
                </tr>
              </thead>
              <tbody>
                {actionsQuery.data!.actions.map((a) => (
                  <tr key={a.id} className="border-b border-border/50 align-top">
                    <td className="py-2 pr-3 text-xs text-muted-foreground whitespace-nowrap">{new Date(a.createdAt).toLocaleString()}</td>
                    <td className="py-2 pr-3">
                      <span className="font-mono text-xs text-primary">{a.actionType}</span>
                      {a.campaignId && <div className="text-xs text-muted-foreground">Campaign {a.campaignId}</div>}
                      {a.afterState && <div className="text-xs text-muted-foreground mt-0.5 truncate max-w-[280px]">after: {a.afterState}</div>}
                      {a.errorMessage && <div className="text-xs text-red-400 mt-0.5">error: {a.errorMessage}</div>}
                    </td>
                    <td className="py-2">
                      {a.status === "success" ? (
                        <span className="inline-flex items-center gap-1 text-[10px] font-bold text-emerald-400"><CheckCircle2 className="h-3 w-3" /> success</span>
                      ) : (
                        <span className="inline-flex items-center gap-1 text-[10px] font-bold text-red-400"><AlertCircle className="h-3 w-3" /> failed</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}

// ── Per-campaign actions (pause / resume / budget) ──────────────────────────────

export function GoogleAdsCampaignActions({ projectId, campaign, onChanged }: {
  projectId: number;
  campaign: GoogleCampaign;
  onChanged: () => void;
}) {
  const { toast } = useToast();
  const externalId = campaign.externalId;

  const statusMutation = useMutation({
    mutationFn: async (status: "ENABLED" | "PAUSED") => {
      const r = await fetch(`/api/projects/${projectId}/google-ads/campaigns/${externalId}/status`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status }),
      });
      const d = await r.json() as { error?: string };
      if (!r.ok) throw new Error(d.error ?? "Status update failed");
    },
    onSuccess: () => { toast({ title: "Campaign updated" }); onChanged(); },
    onError: (err) => toast({ title: "Update failed", description: String(err), variant: "destructive" }),
  });

  const [editingBudget, setEditingBudget] = useState(false);
  const [budgetInput, setBudgetInput] = useState("");
  const budgetMutation = useMutation({
    mutationFn: async (amount: number) => {
      const r = await fetch(`/api/projects/${projectId}/google-ads/campaigns/${externalId}/budget`, {
        method: "PATCH",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ budgetAmount: amount }),
      });
      const d = await r.json() as { error?: string };
      if (!r.ok) throw new Error(d.error ?? "Budget update failed");
    },
    onSuccess: () => { toast({ title: "Budget updated" }); setEditingBudget(false); onChanged(); },
    onError: (err) => toast({ title: "Budget update failed", description: String(err), variant: "destructive" }),
  });

  if (!externalId) return null;
  const isActive = campaign.status === "active";

  return (
    <div className="mt-4 pt-4 border-t border-border flex flex-wrap items-center gap-2">
      {isActive ? (
        <button
          onClick={() => statusMutation.mutate("PAUSED")}
          disabled={statusMutation.isPending}
          className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-yellow-500/10 hover:bg-yellow-500/20 border border-yellow-500/20 text-yellow-400 text-xs font-bold transition-colors disabled:opacity-40"
        >
          {statusMutation.isPending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Pause className="h-3.5 w-3.5" />} Pause
        </button>
      ) : (
        <button
          onClick={() => statusMutation.mutate("ENABLED")}
          disabled={statusMutation.isPending}
          className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-emerald-500/10 hover:bg-emerald-500/20 border border-emerald-500/20 text-emerald-400 text-xs font-bold transition-colors disabled:opacity-40"
        >
          {statusMutation.isPending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Play className="h-3.5 w-3.5" />} Resume
        </button>
      )}

      {editingBudget ? (
        <div className="flex items-center gap-1.5">
          <span className="text-xs text-muted-foreground">$</span>
          <input
            value={budgetInput}
            onChange={(e) => setBudgetInput(e.target.value)}
            inputMode="decimal"
            className="w-24 bg-black/30 border border-border rounded-lg px-2 py-1.5 text-xs text-white focus:outline-none focus:border-[#4285F4]/40"
          />
          <button
            onClick={() => budgetMutation.mutate(Number(budgetInput))}
            disabled={budgetMutation.isPending || !(Number(budgetInput) > 0)}
            className="px-2.5 py-1.5 rounded-lg bg-[#4285F4]/10 hover:bg-[#4285F4]/20 border border-[#4285F4]/20 text-[#4285F4] text-xs font-bold disabled:opacity-40"
          >
            Save
          </button>
          <button onClick={() => setEditingBudget(false)} className="px-2 py-1.5 rounded-lg text-muted-foreground hover:text-white text-xs">Cancel</button>
        </div>
      ) : (
        <button
          onClick={() => { setBudgetInput(String(campaign.budget ?? "")); setEditingBudget(true); }}
          className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#4285F4]/10 hover:bg-[#4285F4]/20 border border-[#4285F4]/20 text-[#4285F4] text-xs font-bold transition-colors"
        >
          <DollarSign className="h-3.5 w-3.5" /> {campaign.budget != null ? `$${Number(campaign.budget).toFixed(2)}` : "Edit budget"}
        </button>
      )}
    </div>
  );
}

// ── small helpers ───────────────────────────────────────────────────────────────

const inputCls = "w-full bg-black/30 border border-border rounded-lg px-3 py-2 text-sm text-white placeholder:text-muted-foreground focus:outline-none focus:border-[#4285F4]/40";

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="block">
      <span className="text-xs text-muted-foreground mb-1 block">{label}</span>
      {children}
    </label>
  );
}
