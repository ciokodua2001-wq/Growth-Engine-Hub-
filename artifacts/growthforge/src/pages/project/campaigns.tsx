import { useParams, useSearch, Link } from "wouter";
import {
  useListCampaigns,
  useCreateCampaign,
  useUpdateCampaign,
  useGetProject,
  getListCampaignsQueryKey,
  getGetProjectQueryKey,
} from "@workspace/api-client-react";
import { motion, AnimatePresence } from "framer-motion";
import { useQueryClient, useQuery, useMutation } from "@tanstack/react-query";
import {
  Loader2, Target, Plus, X, RefreshCw, Link2, Unlink,
  CheckCircle2, AlertCircle, Clock, Wand2, ChevronRight, ChevronLeft,
  Send, History, Bot,
} from "lucide-react";
import { useToast } from "@/hooks/use-toast";
import { useState, useEffect, useRef } from "react";
import { TrialGate } from "@/components/ui/trial-gate";
import { useCurrentUser } from "@/hooks/use-current-user";
import { isTrialPlan, meetsMinPlanClient, isUpgradeError } from "@/lib/plan-access";
import { PublishGoogleAdsModal, AuditHistoryModal, GoogleAdsCampaignActions, type GoogleCampaign } from "./google-ads-actions";
import { PublishMetaAdsModal, MetaAuditHistoryModal, MetaAdsCampaignActions, type MetaCampaign } from "./meta-ads-actions";

const statusColors: Record<string, string> = {
  draft:     "bg-slate-500/15 text-slate-400 border-slate-500/20",
  active:    "bg-emerald-500/15 text-emerald-400 border-emerald-500/20",
  paused:    "bg-yellow-500/15 text-yellow-400 border-yellow-500/20",
  completed: "bg-blue-500/15 text-blue-400 border-blue-500/20",
};

const platformOpts = ["Google", "Meta", "LinkedIn", "TikTok", "YouTube", "Email"];

// ── Google Ads connection panel ───────────────────────────────────────────────

interface AdStatus {
  connected: boolean;
  devTokenConfigured: boolean;
  oauthConfigured: boolean;
  account: { customerId: string | null; accountName: string | null; accountEmail: string | null; lastSyncAt: string | null } | null;
}

function ConnectGoogleAdsGuide({ onClose, onStart }: { onClose: () => void; onStart: () => void }) {
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm" onClick={onClose}>
      <div className="w-full max-w-md p-6 rounded-2xl bg-card border border-border" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center justify-between mb-3">
          <h3 className="font-bold text-lg">Connect Google Ads</h3>
          <button onClick={onClose} className="text-muted-foreground hover:text-white transition-colors"><X className="h-5 w-5" /></button>
        </div>
        <div className="space-y-3">
          <div className="p-3 rounded-xl bg-[#4285F4]/10 border border-[#4285F4]/20 text-sm">
            <p className="font-semibold text-[#4285F4]">Next, Google will ask you to choose an account.</p>
            <p className="mt-1 text-foreground/90">Pick the Google account you use to sign in to <strong>Google Ads</strong> (ads.google.com) - the one that manages your ad campaigns.</p>
          </div>
          <ol className="space-y-2 text-xs text-muted-foreground list-decimal list-inside">
            <li>This is <strong className="text-foreground/80">not</strong> your GrowthForge login - it's your Google account.</li>
            <li>It must have a Google Ads account (a 10-digit Customer ID). If you've never run ads before, create the account at ads.google.com first.</li>
            <li>After you authorize, we'll ask for that 10-digit Customer ID so we publish to the right account.</li>
          </ol>
        </div>
        <div className="mt-5 flex items-center gap-3">
          <button onClick={onClose} className="flex-1 py-3 rounded-xl bg-secondary hover:bg-secondary/80 border border-border font-bold text-sm transition-colors">Cancel</button>
          <button onClick={onStart} className="flex-1 py-3 rounded-xl bg-[#4285F4] hover:bg-[#4285F4]/90 text-white font-bold text-sm transition-colors">Continue to Google</button>
        </div>
      </div>
    </div>
  );
}

function GoogleAdsPanel({ projectId }: { projectId: number }) {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const search = useSearch();

  const statusQuery = useQuery<AdStatus>({
    queryKey: ["google-ads-status", projectId],
    queryFn: async () => {
      const r = await fetch(`/api/projects/${projectId}/google-ads/status`, { credentials: "include" });
      if (!r.ok) throw new Error("Failed to load status");
      return r.json();
    },
    refetchOnWindowFocus: false,
  });

  useEffect(() => {
    const params = new URLSearchParams(search);
    if (params.get("google_ads") === "connected") {
      toast({ title: "Google Ads connected!", description: "You can now sync your campaigns." });
      statusQuery.refetch();
    } else if (params.get("google_ads") === "error") {
      toast({ title: "Connection failed", description: "Could not connect Google Ads. Please try again.", variant: "destructive" });
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [search]);

  const syncMutation = useMutation({
    mutationFn: async () => {
      const r = await fetch(`/api/projects/${projectId}/google-ads/sync`, {
        method: "POST",
        credentials: "include",
      });
      if (!r.ok) { const d = await r.json() as { error: string }; throw new Error(d.error); }
      return r.json() as Promise<{ synced: number; message: string }>;
    },
    onSuccess: (data) => {
      toast({ title: "Synced!", description: data.message });
      statusQuery.refetch();
      queryClient.invalidateQueries({ queryKey: getListCampaignsQueryKey(projectId) });
    },
    onError: (err) => toast({ title: "Sync failed", description: String(err), variant: "destructive" }),
  });

  const disconnectMutation = useMutation({
    mutationFn: async () => {
      const r = await fetch(`/api/projects/${projectId}/google-ads/disconnect`, {
        method: "DELETE",
        credentials: "include",
      });
      if (!r.ok) throw new Error("Disconnect failed");
    },
    onSuccess: () => {
      toast({ title: "Disconnected from Google Ads" });
      statusQuery.refetch();
      queryClient.invalidateQueries({ queryKey: getListCampaignsQueryKey(projectId) });
    },
  });

  const connectMutation = useMutation({
    mutationFn: async () => {
      const r = await fetch(`/api/projects/${projectId}/google-ads/auth-url`, { credentials: "include" });
      if (!r.ok) throw new Error("Could not get auth URL");
      const { url } = await r.json() as { url: string };
      window.location.href = url;
    },
    onError: (err) => toast({ title: "Error", description: String(err), variant: "destructive" }),
  });

  const [showPublish, setShowPublish] = useState(false);
  const [showConnectGuide, setShowConnectGuide] = useState(false);
  const [customerIdInput, setCustomerIdInput] = useState("");
  const setCustomerIdMutation = useMutation({
    mutationFn: async (cid: string) => {
      const r = await fetch(`/api/projects/${projectId}/google-ads/customer-id`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ customerId: cid }),
      });
      if (!r.ok) { const d = await r.json() as { error: string }; throw new Error(d.error); }
      return r.json() as Promise<{ customerId: string }>;
    },
    onSuccess: () => {
      toast({ title: "Account ID saved", description: "Click Sync Now to import your campaigns." });
      setCustomerIdInput("");
      statusQuery.refetch();
    },
    onError: (err) => toast({ title: "Error", description: String(err), variant: "destructive" }),
  });

  const status = statusQuery.data;
  const loading = statusQuery.isLoading;

  if (loading) {
    return (
      <div className="mb-6 p-4 rounded-xl border border-border bg-card/50 flex items-center gap-3 text-muted-foreground text-sm">
        <Loader2 className="h-4 w-4 animate-spin shrink-0" /> Checking Google Ads connection...
      </div>
    );
  }

  if (statusQuery.isError) {
    return (
      <div className="mb-6 p-5 rounded-xl border border-border bg-card/50">
        <div className="flex items-center gap-3 mb-3">
          <div className="p-2 rounded-lg bg-[#4285F4]/10">
            <GoogleAdsIcon />
          </div>
          <div>
            <p className="font-semibold text-sm">Connect Google Ads</p>
            <p className="text-xs text-muted-foreground">Sign in again to check this connection</p>
          </div>
          <span className="ml-auto flex items-center gap-1.5 text-xs text-yellow-400 font-medium">
            <AlertCircle className="h-3.5 w-3.5" /> Session required
          </span>
        </div>
        <p className="text-xs text-muted-foreground">
          The API could not verify Google Ads because this tab is signed out or the session expired. Sign in, then reopen Campaign Manager.
        </p>
      </div>
    );
  }

  // OAuth not configured yet
  if (!status?.oauthConfigured) {
    return (
      <div className="mb-6 p-5 rounded-xl border border-border bg-card/50">
        <div className="flex items-center gap-3 mb-3">
          <div className="p-2 rounded-lg bg-[#4285F4]/10">
            <GoogleAdsIcon />
          </div>
          <div>
            <p className="font-semibold text-sm">Connect Google Ads</p>
            <p className="text-xs text-muted-foreground">Import real campaign data automatically</p>
          </div>
          <span className="ml-auto flex items-center gap-1.5 text-xs text-yellow-400 font-medium">
            <Clock className="h-3.5 w-3.5" /> Setup pending
          </span>
        </div>
        <p className="text-xs text-muted-foreground">
          Add <code className="bg-secondary px-1 py-0.5 rounded text-[#00E676]">GOOGLE_ADS_CLIENT_ID</code> and <code className="bg-secondary px-1 py-0.5 rounded text-[#00E676]">GOOGLE_ADS_CLIENT_SECRET</code> to the server <code className="bg-secondary px-1 py-0.5 rounded">.env</code>, register the OAuth redirect URI, then restart the API.
        </p>
      </div>
    );
  }

  if (status.connected && status.account) {
    const lastSync = status.account.lastSyncAt
      ? new Date(status.account.lastSyncAt).toLocaleString()
      : "Never";

    return (
      <div className="mb-6 p-4 rounded-xl border border-[#00E676]/20 bg-[#00E676]/5">
        {/* Row 1: icon + name + badge */}
        <div className="flex items-center gap-2.5 mb-2">
          <div className="p-2 rounded-lg bg-[#4285F4]/10 shrink-0">
            <GoogleAdsIcon />
          </div>
          <p className="font-semibold text-sm">Google Ads</p>
          <span className="flex items-center gap-1 text-[10px] font-bold text-emerald-400 bg-emerald-500/10 border border-emerald-500/20 px-2 py-0.5 rounded shrink-0">
            <CheckCircle2 className="h-3 w-3" /> Connected
          </span>
        </div>
        {/* Row 2: account info */}
        <p className="text-xs text-muted-foreground mb-3 pl-0.5">
          {status.account.accountEmail ?? status.account.accountName ?? `Customer: ${status.account.customerId}`}
          <span className="mx-1.5 opacity-40">·</span>
          Last sync: {lastSync}
        </p>
        {!status.devTokenConfigured && (
          <p className="text-xs text-yellow-400/80 mb-2 flex items-center gap-1.5">
            <AlertCircle className="h-3 w-3 shrink-0" /> Developer token pending approval
          </p>
        )}
        {/* Row 3: action buttons */}
        <div className="flex items-center gap-2">
          <button
            onClick={() => setShowPublish(true)}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#4285F4] hover:bg-[#4285F4]/90 text-white text-xs font-bold transition-colors"
          >
            <Send className="h-3.5 w-3.5" /> Publish New Campaign
          </button>
          <button
            onClick={() => syncMutation.mutate()}
            disabled={syncMutation.isPending || !status.devTokenConfigured}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#00E676]/10 hover:bg-[#00E676]/20 border border-[#00E676]/20 text-[#00E676] text-xs font-bold transition-colors disabled:opacity-40"
          >
            {syncMutation.isPending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
            Sync Now
          </button>
          <button
            onClick={() => disconnectMutation.mutate()}
            disabled={disconnectMutation.isPending}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg hover:bg-red-500/10 border border-border hover:border-red-500/20 text-muted-foreground hover:text-red-400 text-xs font-medium transition-colors"
          >
            <Unlink className="h-3.5 w-3.5" /> Disconnect
          </button>
        </div>
        {showPublish && (
          <PublishGoogleAdsModal
            projectId={projectId}
            isConnected={true}
            onClose={() => setShowPublish(false)}
            onPublished={() => {
              void queryClient.invalidateQueries({ queryKey: getListCampaignsQueryKey(projectId) });
              statusQuery.refetch();
            }}
          />
        )}
        {!status.account.customerId && (
          <div className="mt-3 pt-3 border-t border-[#00E676]/10">
            <p className="text-xs text-yellow-400/80 mb-2">
              Account ID not detected automatically. Enter your Google Ads Customer ID (e.g. <code className="bg-black/20 px-1 rounded">549-416-8584</code>) to enable sync:
            </p>
            <div className="flex items-center gap-2">
              <input
                type="text"
                value={customerIdInput}
                onChange={e => setCustomerIdInput(e.target.value)}
                placeholder="e.g. 549-416-8584"
                className="flex-1 bg-black/30 border border-border rounded-lg px-3 py-1.5 text-xs text-white placeholder:text-muted-foreground focus:outline-none focus:border-[#00E676]/40"
              />
              <button
                onClick={() => setCustomerIdMutation.mutate(customerIdInput)}
                disabled={!customerIdInput.trim() || setCustomerIdMutation.isPending}
                className="px-3 py-1.5 rounded-lg bg-[#00E676]/10 hover:bg-[#00E676]/20 border border-[#00E676]/20 text-[#00E676] text-xs font-bold transition-colors disabled:opacity-40"
              >
                {setCustomerIdMutation.isPending ? <Loader2 className="h-3 w-3 animate-spin" /> : "Save"}
              </button>
            </div>
          </div>
        )}
        {!status.devTokenConfigured && (
          <p className="mt-3 text-xs text-yellow-400/80">
            Your developer token is awaiting Google's approval. Once approved, add <code className="bg-black/20 px-1 rounded">GOOGLE_ADS_DEVELOPER_TOKEN</code> to the server <code className="bg-black/20 px-1 rounded">.env</code> and click Sync.
          </p>
        )}
      </div>
    );
  }

  return (
    <div className="mb-6 p-4 rounded-xl border border-border bg-card/50">
      <div className="flex items-center gap-2.5 mb-3">
        <div className="p-2 rounded-lg bg-[#4285F4]/10 shrink-0">
          <GoogleAdsIcon />
        </div>
        <div className="min-w-0">
          <p className="font-semibold text-sm">Google Ads</p>
          <p className="text-xs text-muted-foreground">Connect your account to publish live campaigns or run dry-run validation tests</p>
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <button
          onClick={() => setShowConnectGuide(true)}
          disabled={connectMutation.isPending}
          className="flex-1 min-w-[200px] flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl bg-[#4285F4] hover:bg-[#4285F4]/90 text-white text-sm font-bold transition-colors disabled:opacity-50"
        >
          {connectMutation.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Link2 className="h-4 w-4" />}
          Connect Google Ads
        </button>
        <button
          onClick={() => setShowPublish(true)}
          className="flex-1 min-w-[200px] flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl bg-secondary hover:bg-secondary/80 border border-border text-foreground text-sm font-bold transition-colors"
        >
          <Send className="h-4 w-4 text-[#4285F4]" />
          Publish / Dry-Run Test
        </button>
      </div>
      {showPublish && (
        <PublishGoogleAdsModal
          projectId={projectId}
          isConnected={false}
          onClose={() => setShowPublish(false)}
          onPublished={() => {
            void queryClient.invalidateQueries({ queryKey: getListCampaignsQueryKey(projectId) });
            statusQuery.refetch();
          }}
        />
      )}
      {showConnectGuide && (
        <ConnectGoogleAdsGuide
          onClose={() => setShowConnectGuide(false)}
          onStart={() => { setShowConnectGuide(false); connectMutation.mutate(); }}
        />
      )}
    </div>
  );
}

function GoogleAdsIcon() {
  return (
    <svg viewBox="0 0 24 24" className="h-5 w-5" fill="none" xmlns="http://www.w3.org/2000/svg">
      <path d="M2 16.5L8.5 5l3.5 6-3 5.5H2z" fill="#FBBC04"/>
      <path d="M21.5 16.5h-7L11 11l3.5-6L21.5 16.5z" fill="#4285F4"/>
      <circle cx="17.5" cy="16.5" r="3.5" fill="#34A853"/>
    </svg>
  );
}

// ── Meta Ads connection panel ─────────────────────────────────────────────────

interface MetaStatus {
  connected: boolean;
  oauthConfigured: boolean;
  tokenExpiresSoon: boolean;
  account: { customerId: string | null; accountName: string | null; accountEmail: string | null; lastSyncAt: string | null } | null;
}

function MetaIcon() {
  return (
    <svg viewBox="0 0 24 24" className="h-5 w-5" fill="none" xmlns="http://www.w3.org/2000/svg">
      <path d="M12 2C6.477 2 2 6.477 2 12c0 4.991 3.657 9.128 8.438 9.879V14.89h-2.54V12h2.54V9.797c0-2.506 1.492-3.89 3.777-3.89 1.094 0 2.238.195 2.238.195v2.46h-1.26c-1.243 0-1.63.771-1.63 1.562V12h2.773l-.443 2.89h-2.33v6.989C18.343 21.129 22 16.99 22 12c0-5.523-4.477-10-10-10z" fill="#1877F2"/>
    </svg>
  );
}

function MetaAdsPanel({ projectId }: { projectId: number }) {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const search = useSearch();
  const [showPublish, setShowPublish] = useState(false);
  const [showActivity, setShowActivity] = useState(false);

  const statusQuery = useQuery<MetaStatus>({
    queryKey: ["meta-status", projectId],
    queryFn: async () => {
      const r = await fetch(`/api/projects/${projectId}/meta-ads/status`, { credentials: "include" });
      if (!r.ok) throw new Error("Failed to load status");
      return r.json();
    },
    refetchOnWindowFocus: false,
  });

  useEffect(() => {
    const params = new URLSearchParams(search);
    if (params.get("meta") === "connected") {
      toast({ title: "Meta connected!", description: "You can now sync your Facebook/Instagram campaigns." });
      statusQuery.refetch();
    } else if (params.get("meta") === "error") {
      toast({ title: "Meta connection failed", description: "Could not connect Meta Ads. Please try again.", variant: "destructive" });
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [search]);

  const syncMutation = useMutation({
    mutationFn: async () => {
      const r = await fetch(`/api/projects/${projectId}/meta-ads/sync`, { method: "POST", credentials: "include" });
      if (!r.ok) { const d = await r.json() as { error: string }; throw new Error(d.error); }
      return r.json() as Promise<{ synced: number; message: string }>;
    },
    onSuccess: (data) => {
      toast({ title: "Synced!", description: data.message });
      statusQuery.refetch();
      queryClient.invalidateQueries({ queryKey: getListCampaignsQueryKey(projectId) });
    },
    onError: (err) => toast({ title: "Sync failed", description: String(err), variant: "destructive" }),
  });

  const disconnectMutation = useMutation({
    mutationFn: async () => {
      const r = await fetch(`/api/projects/${projectId}/meta-ads/disconnect`, { method: "DELETE", credentials: "include" });
      if (!r.ok) throw new Error("Disconnect failed");
    },
    onSuccess: () => {
      toast({ title: "Disconnected from Meta Ads" });
      statusQuery.refetch();
      queryClient.invalidateQueries({ queryKey: getListCampaignsQueryKey(projectId) });
    },
  });

  const connectMutation = useMutation({
    mutationFn: async () => {
      const r = await fetch(`/api/projects/${projectId}/meta-ads/auth-url`, { credentials: "include" });
      if (!r.ok) throw new Error("Could not get auth URL");
      const { url } = await r.json() as { url: string };
      window.location.href = url;
    },
    onError: (err) => toast({ title: "Error", description: String(err), variant: "destructive" }),
  });

  const status = statusQuery.data;
  if (statusQuery.isLoading) return null;

  if (statusQuery.isError) {
    return (
      <div className="mb-3 p-4 rounded-xl border border-border bg-card/50">
        <div className="flex items-center gap-2.5 mb-2">
          <div className="p-2 rounded-lg bg-[#1877F2]/10 shrink-0"><MetaIcon /></div>
          <div className="flex-1 min-w-0">
            <p className="font-semibold text-sm">Connect Meta Ads</p>
            <p className="text-xs text-muted-foreground">Sign in again to check this connection</p>
          </div>
          <span className="flex items-center gap-1.5 text-xs text-yellow-400 font-medium shrink-0">
            <AlertCircle className="h-3.5 w-3.5" /> Session required
          </span>
        </div>
        <p className="text-xs text-muted-foreground">
          The API could not verify Meta Ads because this tab is signed out or the session expired. Sign in, then reopen Campaign Manager.
        </p>
      </div>
    );
  }

  if (!status?.oauthConfigured) {
    return (
      <div className="mb-3 p-4 rounded-xl border border-border bg-card/50">
        <div className="flex items-center gap-2.5 mb-2">
          <div className="p-2 rounded-lg bg-[#1877F2]/10 shrink-0"><MetaIcon /></div>
          <div className="flex-1 min-w-0">
            <p className="font-semibold text-sm">Meta Ads</p>
            <p className="text-xs text-muted-foreground">Validate and publish Facebook & Instagram campaigns</p>
          </div>
        </div>
        <p className="text-xs text-muted-foreground mb-3">
          Live publishing is being finalized. You can still run a dry-run to validate your campaign structure, character limits, and budget.
        </p>
        <button
          onClick={() => setShowPublish(true)}
          className="w-full flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl bg-secondary hover:bg-secondary/80 border border-border text-foreground text-sm font-bold transition-colors"
        >
          <Send className="h-4 w-4 text-[#1877F2]" />
          Publish / Dry-Run Test
        </button>
        {showPublish && (
          <PublishMetaAdsModal
            projectId={projectId}
            isConnected={false}
            onClose={() => setShowPublish(false)}
            onPublished={() => {
              void queryClient.invalidateQueries({ queryKey: getListCampaignsQueryKey(projectId) });
              statusQuery.refetch();
            }}
          />
        )}
      </div>
    );
  }

  if (status.connected && status.account) {
    const lastSync = status.account.lastSyncAt ? new Date(status.account.lastSyncAt).toLocaleString() : "Never";
    return (
      <div className="mb-3 p-4 rounded-xl border border-[#1877F2]/20 bg-[#1877F2]/5">
        {/* Row 1: icon + name + badge */}
        <div className="flex items-center gap-2.5 mb-2">
          <div className="p-2 rounded-lg bg-[#1877F2]/10 shrink-0"><MetaIcon /></div>
          <p className="font-semibold text-sm">Meta Ads</p>
          <span className="flex items-center gap-1 text-[10px] font-bold text-emerald-400 bg-emerald-500/10 border border-emerald-500/20 px-2 py-0.5 rounded shrink-0">
            <CheckCircle2 className="h-3 w-3" /> Connected
          </span>
          {status.tokenExpiresSoon && (
            <span className="flex items-center gap-1 text-[10px] text-yellow-400 font-medium shrink-0">
              <AlertCircle className="h-3 w-3" /> Expiring soon
            </span>
          )}
        </div>
        {/* Row 2: account info */}
        <p className="text-xs text-muted-foreground mb-3 pl-0.5">
          {status.account.accountEmail ?? status.account.accountName ?? `Account: ${status.account.customerId}`}
          <span className="mx-1.5 opacity-40">·</span>
          Last sync: {lastSync}
        </p>
        {/* Row 3: action buttons */}
        <div className="flex items-center gap-2 flex-wrap">
          <button
            onClick={() => setShowPublish(true)}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#1877F2] hover:bg-[#1877F2]/90 text-white text-xs font-bold transition-colors"
          >
            <Send className="h-3.5 w-3.5" /> Publish New Campaign
          </button>
          <button
            onClick={() => setShowActivity(true)}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-secondary hover:bg-secondary/70 border border-border text-foreground text-xs font-bold transition-colors"
          >
            <History className="h-3.5 w-3.5" /> Activity
          </button>
          <button
            onClick={() => syncMutation.mutate()}
            disabled={syncMutation.isPending}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#1877F2]/10 hover:bg-[#1877F2]/20 border border-[#1877F2]/20 text-[#1877F2] text-xs font-bold transition-colors disabled:opacity-40"
          >
            {syncMutation.isPending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
            Sync Now
          </button>
          <button
            onClick={() => disconnectMutation.mutate()}
            disabled={disconnectMutation.isPending}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg hover:bg-red-500/10 border border-border hover:border-red-500/20 text-muted-foreground hover:text-red-400 text-xs font-medium transition-colors"
          >
            <Unlink className="h-3.5 w-3.5" /> Disconnect
          </button>
        </div>
        {showPublish && (
          <PublishMetaAdsModal
            projectId={projectId}
            isConnected={true}
            onClose={() => setShowPublish(false)}
            onPublished={() => {
              void queryClient.invalidateQueries({ queryKey: getListCampaignsQueryKey(projectId) });
              statusQuery.refetch();
            }}
          />
        )}
        {showActivity && <MetaAuditHistoryModal projectId={projectId} onClose={() => setShowActivity(false)} />}
        {status.tokenExpiresSoon && (
          <p className="mt-3 text-xs text-yellow-400/80">
            Your Meta access token is expiring soon. Click Disconnect then reconnect to refresh it.
          </p>
        )}
      </div>
    );
  }

  return (
    <div className="mb-3 p-4 rounded-xl border border-border bg-card/50">
      <div className="flex items-center gap-2.5 mb-3">
        <div className="p-2 rounded-lg bg-[#1877F2]/10 shrink-0"><MetaIcon /></div>
        <div className="flex-1 min-w-0">
          <p className="font-semibold text-sm">Meta Ads</p>
          <p className="text-xs text-muted-foreground">Connect your account to publish live campaigns or run dry-run validation tests</p>
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <button
          onClick={() => connectMutation.mutate()}
          disabled={connectMutation.isPending}
          className="flex-1 min-w-[200px] flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl bg-[#1877F2] hover:bg-[#1877F2]/90 text-white text-sm font-bold transition-colors disabled:opacity-50"
        >
          {connectMutation.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Link2 className="h-4 w-4" />}
          Connect Meta Ads
        </button>
        <button
          onClick={() => setShowPublish(true)}
          className="flex-1 min-w-[200px] flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl bg-secondary hover:bg-secondary/80 border border-border text-foreground text-sm font-bold transition-colors"
        >
          <Send className="h-4 w-4 text-[#1877F2]" />
          Publish / Dry-Run Test
        </button>
      </div>
      {showPublish && (
        <PublishMetaAdsModal
          projectId={projectId}
          isConnected={false}
          onClose={() => setShowPublish(false)}
          onPublished={() => {
            void queryClient.invalidateQueries({ queryKey: getListCampaignsQueryKey(projectId) });
            statusQuery.refetch();
          }}
        />
      )}
    </div>
  );
}

// ── New Campaign Modal ─────────────────────────────────────────────────────────

function NewCampaignModal({ projectId, onClose }: { projectId: number; onClose: () => void }) {
  const [name, setName] = useState("");
  const [platform, setPlatform] = useState("Meta");
  const [budget, setBudget] = useState("");
  const createCampaign = useCreateCampaign();
  const queryClient = useQueryClient();
  const { toast } = useToast();

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    createCampaign.mutate(
      { id: projectId, data: { name, platform, budget: budget ? parseFloat(budget) : undefined } },
      {
        onSuccess: () => {
          queryClient.invalidateQueries({ queryKey: getListCampaignsQueryKey(projectId) });
          toast({ title: "Campaign created!" });
          onClose();
        },
        onError: () => toast({ title: "Error", variant: "destructive" }),
      }
    );
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm">
      <motion.div initial={{ opacity: 0, scale: 0.95 }} animate={{ opacity: 1, scale: 1 }} className="bg-card border border-border rounded-2xl p-8 w-full max-w-md mx-4 shadow-2xl">
        <div className="flex items-center justify-between mb-6">
          <h2 className="text-xl font-bold">Create Campaign</h2>
          <button onClick={onClose} className="p-2 rounded-lg hover:bg-secondary text-muted-foreground"><X className="h-4 w-4" /></button>
        </div>
        <form onSubmit={handleSubmit} className="space-y-4">
          <div>
            <label className="text-sm font-medium mb-2 block">Campaign Name</label>
            <input type="text" value={name} onChange={e => setName(e.target.value)} required placeholder="Q1 Brand Awareness" className="w-full bg-secondary border border-border rounded-xl px-4 py-3 text-sm focus:outline-none focus:ring-2 focus:ring-primary/50" />
          </div>
          <div>
            <label className="text-sm font-medium mb-2 block">Platform</label>
            <select value={platform} onChange={e => setPlatform(e.target.value)} className="w-full bg-secondary border border-border rounded-xl px-4 py-3 text-sm focus:outline-none focus:ring-2 focus:ring-primary/50">
              {platformOpts.map(p => <option key={p} value={p}>{p}</option>)}
            </select>
          </div>
          <div>
            <label className="text-sm font-medium mb-2 block">Monthly Budget ($) <span className="text-muted-foreground font-normal">(optional)</span></label>
            <input type="number" value={budget} onChange={e => setBudget(e.target.value)} placeholder="2000" className="w-full bg-secondary border border-border rounded-xl px-4 py-3 text-sm focus:outline-none focus:ring-2 focus:ring-primary/50" />
          </div>
          <button type="submit" disabled={createCampaign.isPending || !name} className="w-full flex items-center justify-center gap-2 bg-primary hover:bg-primary/90 disabled:opacity-50 text-primary-foreground font-bold py-3.5 rounded-xl transition-all mt-2">
            {createCampaign.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Plus className="h-4 w-4" />}
            Create Campaign
          </button>
        </form>
      </motion.div>
    </div>
  );
}

// ── AI Campaign Builder Modal ──────────────────────────────────────────────────

interface CampaignBuilderResult {
  campaign: { id: number; name: string; platform: string; status: string; createdAt: string };
  socialPosts: Array<{ id: number; platform: string; caption: string }>;
  emails: Array<{ id: number; subject: string }>;
  ads: Array<{ id: number; headline: string }>;
}

const CAMPAIGN_GOALS = ["Product Launch", "Brand Awareness", "Seasonal Campaign", "Lead Generation", "Customer Retention"];
const CAMPAIGN_CHANNELS = [
  { id: "social", label: "Social Posts", desc: "Facebook & Instagram posts (4 total)" },
  { id: "email", label: "Email Campaign", desc: "Targeted sales email blast" },
  { id: "ads", label: "Ad Creatives", desc: "Meta ad copy & creatives (3 ads)" },
];

function AICampaignBuilderModal({ projectId, onClose, onBuilt, initialGoal, initialTheme, initialChannels }: { projectId: number; onClose: () => void; onBuilt: () => void; initialGoal?: string; initialTheme?: string; initialChannels?: string[] }) {
  const [step, setStep] = useState<1 | 2 | 3 | 4>(1);
  const [goal, setGoal] = useState(initialGoal ?? "Product Launch");
  const [theme, setTheme] = useState(initialTheme ?? "");
  const [channels, setChannels] = useState<string[]>(initialChannels ?? ["social", "email", "ads"]);
  const [isBuilding, setIsBuilding] = useState(false);
  const buildOpKey = useRef<string>(crypto.randomUUID());
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<CampaignBuilderResult | null>(null);
  const [preview, setPreview] = useState<{ consumption: Array<{ feature: string; label: string; amount: number }>; remaining: Record<string, number> } | null>(null);

  const toggleChannel = (c: string) => setChannels(prev => prev.includes(c) ? prev.filter(x => x !== c) : [...prev, c]);

  const handleBuild = async () => {
    if (!theme.trim() || channels.length === 0) return;
    setIsBuilding(true);
    setError(null);
    try {
      const r = await fetch(`/api/projects/${projectId}/campaigns/build`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ goal, theme, channels, operationKey: buildOpKey.current }),
      });
      const d = await r.json() as CampaignBuilderResult & { error?: string };
      if (!r.ok) { setError(d.error ?? "Failed to build campaign"); return; }
      buildOpKey.current = crypto.randomUUID();
      setResult(d);
      setStep(3);
    } catch {
      setError("Something went wrong. Try again.");
    } finally {
      setIsBuilding(false);
    }
  };

  const handlePreview = async () => {
    if (!theme.trim() || channels.length === 0) return;
    setError(null);
    try {
      const r = await fetch(`/api/projects/${projectId}/campaigns/build`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ goal, theme, channels, preview: true }),
      });
      const d = await r.json() as { consumption: Array<{ feature: string; label: string; amount: number }>; remaining: Record<string, number>; error?: string };
      if (!r.ok) { setError(d.error ?? "Failed to preview campaign"); return; }
      setPreview(d);
      setStep(4);
    } catch {
      setError("Something went wrong. Try again.");
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm">
      <motion.div
        initial={{ opacity: 0, scale: 0.95, y: 16 }}
        animate={{ opacity: 1, scale: 1, y: 0 }}
        exit={{ opacity: 0, scale: 0.95, y: 16 }}
        className="bg-card border border-border rounded-2xl w-full max-w-lg shadow-2xl overflow-hidden"
      >
        <div className="flex items-center justify-between p-6 border-b border-border">
          <div className="flex items-center gap-3">
            <div className="w-8 h-8 rounded-lg bg-primary/15 border border-primary/20 flex items-center justify-center">
              <Wand2 className="h-4 w-4 text-primary" />
            </div>
            <div>
              <h2 className="text-lg font-black">AI Campaign Builder</h2>
              <p className="text-xs text-muted-foreground">
                {step === 1 ? "Define your campaign goal & theme" : step === 2 ? "Choose your channels" : "Campaign generated!"}
              </p>
            </div>
          </div>
          <button onClick={onClose} className="text-muted-foreground hover:text-foreground transition-colors"><X className="h-5 w-5" /></button>
        </div>

        <div className="p-6">
          {step === 1 && (
            <div className="space-y-5">
              <div>
                <label className="text-sm font-bold mb-2 block">Campaign Goal</label>
                <div className="grid grid-cols-2 gap-2">
                  {CAMPAIGN_GOALS.map(g => (
                    <button key={g} onClick={() => setGoal(g)}
                      className={`text-xs font-medium px-3 py-2 rounded-xl border transition-all text-left ${goal === g ? "bg-primary/15 border-primary/30 text-primary" : "bg-secondary/50 border-border text-muted-foreground hover:text-foreground"}`}>
                      {g}
                    </button>
                  ))}
                </div>
              </div>
              <div>
                <label className="text-sm font-bold mb-2 block">Campaign Theme <span className="text-primary">*</span></label>
                <input type="text" value={theme} onChange={e => setTheme(e.target.value)}
                  placeholder='e.g. "Spring Sale - 30% off everything"'
                  className="w-full bg-secondary border border-border rounded-xl px-4 py-2.5 text-sm placeholder-muted-foreground focus:outline-none focus:border-primary/40 transition-colors" />
                <p className="text-xs text-muted-foreground mt-1.5">The central message that unifies all your campaign content</p>
              </div>
            </div>
          )}

          {step === 2 && (
            <div className="space-y-3">
              <p className="text-sm text-muted-foreground mb-1">AI will generate coordinated, on-brand content across all selected channels in one shot.</p>
              {CAMPAIGN_CHANNELS.map(ch => (
                <button key={ch.id} onClick={() => toggleChannel(ch.id)}
                  className={`w-full flex items-center gap-4 p-4 rounded-xl border transition-all text-left ${channels.includes(ch.id) ? "bg-primary/10 border-primary/30" : "bg-secondary/50 border-border hover:border-border/80"}`}>
                  <div className={`w-5 h-5 rounded border-2 flex items-center justify-center shrink-0 transition-colors ${channels.includes(ch.id) ? "bg-primary border-primary" : "border-muted-foreground/40"}`}>
                    {channels.includes(ch.id) && <CheckCircle2 className="h-3 w-3 text-primary-foreground" />}
                  </div>
                  <div>
                    <p className="text-sm font-bold">{ch.label}</p>
                    <p className="text-xs text-muted-foreground">{ch.desc}</p>
                  </div>
                </button>
              ))}
              {error && (
                isUpgradeError(error) ? (
                  <TrialGate
                    className="mt-2"
                    featureName="Upgrade to Unlock"
                    description={error}
                  />
                ) : (
                  <p className="text-xs text-red-400 mt-2">{error}</p>
                )
              )}
            </div>
          )}

          {step === 4 && preview && (
            <div className="space-y-3">
              <div>
                <p className="text-sm font-bold">Confirm Campaign Build</p>
                <p className="text-xs text-muted-foreground mt-0.5">This will generate coordinated content and deduct the following from your monthly allowances.</p>
              </div>
              <div className="space-y-2">
                {preview.consumption.map(item => {
                  const after = Math.max(0, (preview.remaining[item.feature] ?? 0) - item.amount);
                  return (
                    <div key={item.feature} className="flex items-center justify-between p-3 rounded-xl bg-secondary/50 border border-border">
                      <div>
                        <p className="text-sm font-bold">{item.label}</p>
                        <p className="text-xs text-muted-foreground">Generates {item.amount}</p>
                      </div>
                      <div className="text-right">
                        <p className="text-xs text-muted-foreground">-{item.amount}</p>
                        <p className="text-xs font-semibold">{after} remaining</p>
                      </div>
                    </div>
                  );
                })}
              </div>
              <p className="text-xs text-muted-foreground">
                Channels: {channels.map(ch => ch === "social" ? "Social Posts" : ch === "email" ? "Email Campaign" : "Ad Creatives").join(", ")}
              </p>
              {error && <p className="text-xs text-red-400">{error}</p>}
            </div>
          )}

          {step === 3 && result && (
            <div className="space-y-3">
              <div className="p-4 rounded-xl bg-emerald-500/10 border border-emerald-500/20">
                <div className="flex items-center gap-2 mb-1">
                  <CheckCircle2 className="h-4 w-4 text-emerald-400" />
                  <span className="text-sm font-bold text-emerald-400">Campaign Created!</span>
                </div>
                <p className="text-xs text-muted-foreground">"{result.campaign.name}" - content is ready. Open the hubs below to view and edit every asset.</p>
              </div>
              {result.socialPosts.length > 0 && (
                <Link href={`/projects/${projectId}/social`} className="block p-3 rounded-xl bg-secondary/50 border border-border hover:border-primary/40 hover:bg-secondary transition-colors">
                  <div className="flex items-center justify-between">
                    <p className="text-xs font-bold">{result.socialPosts.length} Social Posts → Social Media</p>
                    <span className="text-xs font-semibold text-primary">View →</span>
                  </div>
                  <p className="text-xs text-muted-foreground line-clamp-2 mt-1">{result.socialPosts[0]?.caption}</p>
                </Link>
              )}
              {result.emails.length > 0 && (
                <Link href={`/projects/${projectId}/email`} className="block p-3 rounded-xl bg-secondary/50 border border-border hover:border-primary/40 hover:bg-secondary transition-colors">
                  <div className="flex items-center justify-between">
                    <p className="text-xs font-bold">Email Campaign → Email Marketing</p>
                    <span className="text-xs font-semibold text-primary">View →</span>
                  </div>
                  <p className="text-xs text-muted-foreground mt-1">{result.emails[0]?.subject}</p>
                </Link>
              )}
              {result.ads.length > 0 && (
                <Link href={`/projects/${projectId}/ads`} className="block p-3 rounded-xl bg-secondary/50 border border-border hover:border-primary/40 hover:bg-secondary transition-colors">
                  <div className="flex items-center justify-between">
                    <p className="text-xs font-bold">{result.ads.length} Ad Creatives → Ad Studio</p>
                    <span className="text-xs font-semibold text-primary">View →</span>
                  </div>
                  <p className="text-xs text-muted-foreground mt-1">{result.ads[0]?.headline}</p>
                </Link>
              )}
            </div>
          )}
        </div>

        <div className="flex items-center justify-between p-6 border-t border-border">
          {step === 1 && (
            <>
              <div />
              <button onClick={() => setStep(2)} disabled={!theme.trim()}
                className="flex items-center gap-2 bg-primary hover:bg-primary/90 disabled:opacity-50 text-primary-foreground font-bold px-5 py-2.5 rounded-xl text-sm transition-colors">
                Next <ChevronRight className="h-4 w-4" />
              </button>
            </>
          )}
          {step === 2 && (
            <>
              <button onClick={() => setStep(1)} className="flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground transition-colors">
                <ChevronLeft className="h-4 w-4" /> Back
              </button>
              <button onClick={handlePreview} disabled={channels.length === 0 || isBuilding}
                className="flex items-center gap-2 bg-primary hover:bg-primary/90 disabled:opacity-50 text-primary-foreground font-bold px-5 py-2.5 rounded-xl text-sm transition-colors">
                <Wand2 className="h-4 w-4" /> Review & Confirm
              </button>
            </>
          )}
          {step === 4 && (
            <>
              <button onClick={() => setStep(2)} className="flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground transition-colors">
                <ChevronLeft className="h-4 w-4" /> Back
              </button>
              <button onClick={handleBuild} disabled={isBuilding}
                className="flex items-center gap-2 bg-primary hover:bg-primary/90 disabled:opacity-50 text-primary-foreground font-bold px-5 py-2.5 rounded-xl text-sm transition-colors">
                {isBuilding ? <><Loader2 className="h-4 w-4 animate-spin" /> Generating...</> : <><Wand2 className="h-4 w-4" /> Confirm & Generate</>}
              </button>
            </>
          )}
          {step === 3 && (
            <>
              <div />
              <button onClick={() => { onBuilt(); onClose(); }}
                className="flex items-center gap-2 bg-primary hover:bg-primary/90 text-primary-foreground font-bold px-5 py-2.5 rounded-xl text-sm transition-colors">
                Done <ChevronRight className="h-4 w-4" />
              </button>
            </>
          )}
        </div>
      </motion.div>
    </div>
  );
}

// ── AI Campaign Strategist ──────────────────────────────────────────────────
// Day-one, grounded campaign opportunities built from the business analysis.
// Works WITHOUT a connected ad account, and every card turns into real campaign
// assets via the AI Builder ("Build complete campaign").

interface StrategistOpportunity {
  title: string;
  platform: string;
  campaignType?: string;
  priority?: string;
  description: string;
  suggestedBudgetMin?: number;
  suggestedBudgetMax?: number;
  primaryKpi?: string;
  testDurationDays?: number;
  funnelStage?: string;
  creativeFormat?: string;
  why?: string;
}

interface StrategistResponse {
  strategicInsight?: string;
  opportunities?: StrategistOpportunity[];
  generatedAt?: string;
}

interface PublishSeed {
  name?: string;
  budget?: string | number;
  finalUrl?: string;
  headline?: string;
  description?: string;
}

function truncateAtWord(text: string | null | undefined, max: number): string {
  const t = (text ?? "").trim();
  if (t.length <= max) return t;
  const cut = t.slice(0, max);
  const lastSpace = cut.lastIndexOf(" ");
  return (lastSpace > 0 ? cut.slice(0, lastSpace) : cut).replace(/[.,;:!?-]+$/, "").trim();
}

const PRIORITY_STYLES: Record<string, string> = {
  high: "bg-red-500/10 text-red-400 border-red-500/20",
  medium: "bg-amber-500/10 text-amber-400 border-amber-500/20",
  low: "bg-slate-500/10 text-slate-300 border-slate-500/20",
};

// Map a strategist opportunity onto the AI Builder's goal/theme/channels so
// "Build complete campaign" produces an actual campaign blueprint + assets.
export function opportunityToBuilderSeed(opp: StrategistOpportunity): { goal: string; theme: string; channels: string[] } {
  const platform = (opp.platform ?? "").toLowerCase();
  const type = (opp.campaignType ?? "").toLowerCase();
  const stage = (opp.funnelStage ?? "").toLowerCase();
  const goal = /lead|signup|acquisition/.test(type) ? "Lead Generation"
    : /retention/.test(type) || /retention/.test(stage) ? "Customer Retention"
    : /awareness|consideration/.test(type) || /awareness|consideration/.test(stage) ? "Brand Awareness"
    : "Product Launch";
  const channels: string[] = [];
  if (/meta|instagram|facebook|tiktok|social/.test(platform)) channels.push("social", "ads");
  else if (/youtube|video/.test(platform)) channels.push("ads", "social");
  else if (/email/.test(platform)) channels.push("email");
  else channels.push("ads");
  const theme = `${opp.title}${opp.description ? `: ${opp.description}` : ""}`.slice(0, 280);
  return { goal, theme, channels: Array.from(new Set(channels)) };
}

function AICampaignStrategistPanel({ projectId, onBuild }: { projectId: number; onBuild: (opp: StrategistOpportunity) => void }) {
  const { data, isLoading, isError, error, refetch, isFetching } = useQuery<StrategistResponse>({
    queryKey: ["campaign-strategist", projectId],
    queryFn: async () => {
      const r = await fetch(`/api/projects/${projectId}/campaigns/strategist`, { credentials: "include" });
      const j = (await r.json().catch(() => ({}))) as StrategistResponse & { error?: string };
      if (!r.ok) throw new Error(j.error || "Could not load campaign strategy");
      return j;
    },
    refetchOnWindowFocus: false,
    retry: false,
  });

  const opportunities = data?.opportunities ?? [];
  const needsAnalysis = isError && /analysis/i.test((error as Error)?.message ?? "");

  const fmtBudget = (opp: StrategistOpportunity) => {
    const lo = opp.suggestedBudgetMin;
    const hi = opp.suggestedBudgetMax;
    if (lo == null && hi == null) return null;
    if (lo != null && hi != null && lo !== hi) return `$${lo}-${hi}/day`;
    const val = lo ?? hi;
    return val != null ? `$${val}/day` : null;
  };

  return (
    <div className="p-5 rounded-xl bg-card border border-border mb-4">
      <div className="flex items-start justify-between gap-3 mb-3">
        <div>
          <h2 className="font-bold flex items-center gap-2">
            <Wand2 className="h-4 w-4 text-primary" /> AI Campaign Strategist
          </h2>
          <p className="text-xs text-muted-foreground mt-0.5">Personalized growth opportunities for your business</p>
        </div>
        <button
          onClick={() => refetch()}
          disabled={isFetching}
          className="flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground transition-colors disabled:opacity-50"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${isFetching ? "animate-spin" : ""}`} /> Refresh
        </button>
      </div>

      {isLoading ? (
        <div className="text-sm text-muted-foreground flex items-center gap-2 py-6 justify-center">
          <Loader2 className="h-4 w-4 animate-spin" /> Analyzing your business to find the highest-impact campaigns...
        </div>
      ) : needsAnalysis ? (
        <div className="rounded-lg border border-amber-400/25 bg-amber-400/5 p-3 text-sm">
          <p className="text-amber-100/90">Run your business analysis first - the strategist needs your market context to recommend campaigns.</p>
          <Link href={`/projects/${projectId}/analysis`} className="inline-flex items-center gap-1 mt-2 text-xs font-semibold text-primary hover:underline">
            Go to Analysis <ChevronRight className="h-3.5 w-3.5" />
          </Link>
        </div>
      ) : isError ? (
        <div className="text-sm text-red-300 flex items-center justify-between gap-3">
          <span className="flex items-center gap-1.5"><AlertCircle className="h-4 w-4 shrink-0" /> {(error as Error)?.message || "Could not load your campaign strategy."}</span>
          <button onClick={() => refetch()} className="text-xs font-semibold text-foreground underline">Try again</button>
        </div>
      ) : opportunities.length === 0 ? (
        <p className="text-sm text-muted-foreground">No opportunities yet. Click Refresh to generate your campaign strategy.</p>
      ) : (
        <div className="space-y-4">
          {data?.strategicInsight && (
            <div className="rounded-lg border border-primary/20 bg-primary/5 p-3">
              <p className="text-[10px] font-bold uppercase tracking-wider text-primary mb-1">Strategic insight</p>
              <p className="text-sm text-foreground/90 leading-relaxed">{data.strategicInsight}</p>
            </div>
          )}

          <div className="flex items-center justify-between">
            <p className="text-[10px] font-bold uppercase tracking-wider text-muted-foreground">Recommended campaigns</p>
            <span className="text-[10px] text-muted-foreground">{opportunities.length} opportunit{opportunities.length === 1 ? "y" : "ies"}</span>
          </div>

          {opportunities.map((opp, i) => {
            const budget = fmtBudget(opp);
            const pr = (opp.priority ?? "").toLowerCase();
            return (
              <div key={`${opp.title}-${i}`} className="rounded-xl border border-border p-4">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <h3 className="font-bold text-sm">{opp.title}</h3>
                    <p className="text-xs text-muted-foreground mt-0.5">
                      {opp.platform}{opp.campaignType ? ` · ${opp.campaignType}` : ""}
                    </p>
                  </div>
                  {opp.priority && (
                    <span className={`shrink-0 text-[10px] font-bold px-2 py-0.5 rounded border ${PRIORITY_STYLES[pr] ?? PRIORITY_STYLES.low}`}>
                      {opp.priority} priority
                    </span>
                  )}
                </div>

                <p className="text-sm text-foreground/80 mt-2 leading-relaxed">{opp.description}</p>

                <div className="grid grid-cols-2 gap-x-4 gap-y-2 mt-3">
                  {budget && (
                    <div>
                      <p className="text-[10px] text-muted-foreground">Suggested test budget</p>
                      <p className="text-sm font-bold">{budget}</p>
                    </div>
                  )}
                  {opp.primaryKpi && (
                    <div>
                      <p className="text-[10px] text-muted-foreground">Primary KPI</p>
                      <p className="text-sm font-bold">{opp.primaryKpi}</p>
                    </div>
                  )}
                  {opp.testDurationDays != null && (
                    <div>
                      <p className="text-[10px] text-muted-foreground">Test duration</p>
                      <p className="text-sm font-bold">{opp.testDurationDays} days</p>
                    </div>
                  )}
                  {opp.funnelStage && (
                    <div>
                      <p className="text-[10px] text-muted-foreground">Funnel stage</p>
                      <p className="text-sm font-bold">{opp.funnelStage}</p>
                    </div>
                  )}
                  {opp.creativeFormat && (
                    <div>
                      <p className="text-[10px] text-muted-foreground">Creative format</p>
                      <p className="text-sm font-bold">{opp.creativeFormat}</p>
                    </div>
                  )}
                </div>

                {opp.why && (
                  <p className="text-xs text-muted-foreground mt-2 leading-relaxed"><span className="font-semibold text-foreground/70">Why:</span> {opp.why}</p>
                )}

                <button
                  onClick={() => onBuild(opp)}
                  className="mt-3 w-full flex items-center justify-center gap-2 bg-primary/15 hover:bg-primary/25 text-primary border border-primary/20 font-bold px-4 py-2.5 rounded-xl text-sm transition-colors"
                >
                  <Wand2 className="h-4 w-4" /> Build complete campaign
                </button>
              </div>
            );
          })}

          <p className="text-[10px] text-muted-foreground/70 leading-relaxed">
            Budgets are hypothetical suggested test ranges, not validated forecasts. GrowthForge never invents competitor statistics, audience sizes or expected returns.
          </p>
        </div>
      )}
    </div>
  );
}

function AutonomousRecommendationBanner({ recommendation }: { recommendation: { action: string; reason: string } | undefined }) {
  if (!recommendation) return null;
  return (
    <div className="mt-4 p-3 rounded-lg border border-primary/20 bg-primary/5">
      <div className="flex items-center gap-2 mb-1">
        <Bot className="h-3.5 w-3.5 text-primary" />
        <span className="text-xs font-bold text-primary">AI recommendation</span>
        <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-primary/15 text-primary uppercase">
          {recommendation.action.replace(/_/g, " ")}
        </span>
      </div>
      <p className="text-xs text-muted-foreground leading-relaxed">{recommendation.reason}</p>
    </div>
  );
}

export default function ProjectCampaigns() {
  const params = useParams<{ projectId: string }>();
  const projectId = parseInt(params.projectId, 10);
  const [showModal, setShowModal] = useState(false);
  const [showBuilder, setShowBuilder] = useState(false);
  const [showActivity, setShowActivity] = useState(false);
  const [builderSeed, setBuilderSeed] = useState<{ goal: string; theme: string; channels: string[] } | null>(null);
  const queryClient = useQueryClient();
  const updateCampaign = useUpdateCampaign();
  const toggleAutonomous = (campaignId: number, value: boolean) => {
    updateCampaign.mutate(
      { id: projectId, campaignId, data: { autonomousOptimization: value } },
      {
        onSuccess: () => void queryClient.invalidateQueries({ queryKey: getListCampaignsQueryKey(projectId) }),
      },
    );
  };
  const { data: campaigns, isLoading } = useListCampaigns(projectId, { query: { queryKey: getListCampaignsQueryKey(projectId), enabled: !!projectId } });
  const { data: project } = useGetProject(projectId, { query: { queryKey: getGetProjectQueryKey(projectId), enabled: !!projectId } });
  const { data: currentUser } = useCurrentUser();
  const trialLocked = isTrialPlan(project?.plan, currentUser);
  const canUseBuilder = meetsMinPlanClient(project?.plan, "get-going", currentUser);

  // Publish handoff: take an AI-built campaign straight into the Google/Meta
  // validate/publish modals, pre-filled with its generated creative.
  const [publishTarget, setPublishTarget] = useState<{ platform: "google" | "meta"; seed: PublishSeed } | null>(null);
  const googleStatusQuery = useQuery<{ connected: boolean }>({
    queryKey: ["google-ads-status", projectId],
    queryFn: async () => {
      const r = await fetch(`/api/projects/${projectId}/google-ads/status`, { credentials: "include" });
      if (!r.ok) throw new Error("status");
      return r.json();
    },
    refetchOnWindowFocus: false,
  });
  const metaStatusQuery = useQuery<{ connected: boolean }>({
    queryKey: ["meta-ads-status", projectId],
    queryFn: async () => {
      const r = await fetch(`/api/projects/${projectId}/meta-ads/status`, { credentials: "include" });
      if (!r.ok) throw new Error("status");
      return r.json();
    },
    refetchOnWindowFocus: false,
  });
  const adCreativesQuery = useQuery<Array<{ headline: string; description?: string | null }>>({
    queryKey: ["ads", projectId],
    queryFn: async () => {
      const r = await fetch(`/api/projects/${projectId}/ads`, { credentials: "include" });
      if (!r.ok) return [];
      return r.json();
    },
    refetchOnWindowFocus: false,
  });
  const autonomousDecisionsQuery = useQuery<{
    decisions: Array<{ campaignId: string | null; afterState: string }>;
  }>({
    queryKey: ["autonomous-decisions", projectId],
    queryFn: async () => {
      const r = await fetch(`/api/projects/${projectId}/autonomous/decisions`, { credentials: "include" });
      if (!r.ok) return { decisions: [] };
      return r.json();
    },
    refetchOnWindowFocus: false,
  });
  const recommendations = new Map<string, { action: string; reason: string }>();
  for (const d of autonomousDecisionsQuery.data?.decisions ?? []) {
    if (!d.campaignId || recommendations.has(d.campaignId)) continue;
    try {
      const parsed = JSON.parse(d.afterState) as { action?: string; reason?: string };
      if (parsed.action && parsed.action !== "NOOP") {
        recommendations.set(d.campaignId, { action: parsed.action, reason: parsed.reason ?? "" });
      }
    } catch { /* ignore malformed JSON */ }
  }
  const openPublisher = (platform: "google" | "meta", campaign: { name: string }) => {
    const ad = adCreativesQuery.data?.[0];
    const headlineMax = platform === "google" ? 30 : 25;
    const descriptionMax = platform === "google" ? 90 : 125;
    setPublishTarget({
      platform,
      seed: {
        name: campaign.name.slice(0, 120),
        finalUrl: project?.websiteUrl ?? "",
        headline: truncateAtWord(ad?.headline, headlineMax),
        description: truncateAtWord(ad?.description, descriptionMax),
      },
    });
  };

  if (trialLocked) {
    return (
      <div className="p-4 sm:p-6 md:p-8 w-full">
        <div className="mb-8">
          <h1 className="text-3xl font-black tracking-tight">Campaign Manager</h1>
          <p className="text-muted-foreground mt-1">AI campaign strategist, builder and optimizer</p>
        </div>
        <TrialGate
          featureName="Campaign Manager"
          description="Included in all paid plans. Connect ad accounts, build coordinated campaigns across channels, and generate AI performance reports."
        />
      </div>
    );
  }

  return (
    <div className="p-4 sm:p-6 md:p-8 w-full">
      <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-4 mb-6">
        <div>
          <h1 className="text-3xl font-black tracking-tight">Campaign Manager</h1>
          <p className="text-muted-foreground mt-1">AI campaign strategist, builder and optimizer</p>
        </div>
        <div className="flex items-center gap-2 flex-wrap justify-end">
          <button
            onClick={() => setShowActivity(true)}
            className="flex items-center gap-2 bg-secondary hover:bg-secondary/70 border border-border text-foreground font-bold px-4 py-2.5 rounded-xl text-sm transition-colors"
          >
            <History className="h-4 w-4" /> Activity
          </button>
          <button
            onClick={() => { setBuilderSeed(null); setShowBuilder(true); }}
            className="flex items-center gap-2 bg-primary/15 hover:bg-primary/25 text-primary border border-primary/20 font-bold px-4 py-2.5 rounded-xl text-sm transition-colors"
          >
            <Wand2 className="h-4 w-4" /> AI Builder
          </button>
          <button
            onClick={() => setShowModal(true)}
            className="flex items-center gap-2 bg-primary hover:bg-primary/90 text-primary-foreground font-bold px-5 py-2.5 rounded-xl text-sm transition-colors"
          >
            <Plus className="h-4 w-4" /> Create Campaign
          </button>
        </div>
      </div>

      <AICampaignStrategistPanel
        projectId={projectId}
        onBuild={(opp) => { setBuilderSeed(opportunityToBuilderSeed(opp)); setShowBuilder(true); }}
      />

      <GoogleAdsPanel projectId={projectId} />
      <MetaAdsPanel projectId={projectId} />

      {isLoading ? (
        <div className="flex items-center justify-center py-32"><Loader2 className="h-8 w-8 animate-spin text-primary" /></div>
      ) : campaigns && campaigns.length > 0 ? (
        <div className="space-y-4">
          <AnimatePresence>
            {campaigns.map((campaign, i) => (
              <motion.div
                key={campaign.id}
                initial={{ opacity: 0, y: 16 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ delay: i * 0.05 }}
                className="p-6 rounded-xl bg-card border border-border"
              >
                <div className="flex items-start justify-between mb-4">
                  <div>
                    <div className="flex items-center gap-2">
                      <h3 className="font-bold text-lg">{campaign.name}</h3>
                      {(campaign as { source?: string }).source === "google_ads" && (
                        <span className="flex items-center gap-1 text-[10px] font-bold px-2 py-0.5 rounded border bg-[#4285F4]/10 text-[#4285F4] border-[#4285F4]/20">
                          <GoogleAdsIcon /> Google Ads
                        </span>
                      )}
                    </div>
                    <div className="flex items-center gap-2 mt-1">
                      <span className="text-xs text-muted-foreground">{campaign.platform}</span>
                      <span className={`text-[10px] font-bold px-2 py-0.5 rounded border ${statusColors[campaign.status] ?? "bg-secondary text-muted-foreground border-border"}`}>
                        {campaign.status}
                      </span>
                    </div>
                  </div>
                  {campaign.roas != null && (
                    <div className="text-right">
                      <div className="text-2xl font-black text-primary">{campaign.roas}x</div>
                      <div className="text-xs text-muted-foreground">ROAS</div>
                    </div>
                  )}
                </div>

                {(campaign as { source?: string }).source === "ai_builder" && (
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-2 mb-3 text-xs">
                    <span className="text-muted-foreground">Generated content:</span>
                    <Link href={`/projects/${projectId}/social`} className="text-primary hover:underline">Social posts</Link>
                    <Link href={`/projects/${projectId}/ads`} className="text-primary hover:underline">Ad creatives</Link>
                    <Link href={`/projects/${projectId}/email`} className="text-primary hover:underline">Email</Link>
                    <span className="text-muted-foreground/40">·</span>
                    <button
                      onClick={() => openPublisher("google", campaign)}
                      className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-[#4285F4]/30 bg-[#4285F4]/10 text-[#4285F4] font-semibold hover:bg-[#4285F4]/20 transition-colors"
                    >
                      <Send className="h-3.5 w-3.5" /> Publish to Google Ads
                    </button>
                    <button
                      onClick={() => openPublisher("meta", campaign)}
                      className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-[#1877F2]/30 bg-[#1877F2]/10 text-[#1877F2] font-semibold hover:bg-[#1877F2]/20 transition-colors"
                    >
                      <Send className="h-3.5 w-3.5" /> Publish to Meta Ads
                    </button>
                  </div>
                )}
                <div className="grid grid-cols-2 md:grid-cols-5 gap-4">
                  {[
                    { label: "Impressions", value: campaign.impressions?.toLocaleString() ?? "-" },
                    { label: "Clicks",      value: campaign.clicks?.toLocaleString() ?? "-" },
                    { label: "Conversions", value: campaign.conversions?.toLocaleString() ?? "-" },
                    { label: "CTR",         value: campaign.ctr != null ? `${Number(campaign.ctr).toFixed(2)}%` : "-" },
                    { label: "CPC",         value: campaign.cpc != null ? `$${Number(campaign.cpc).toFixed(2)}` : "-" },
                  ].map(({ label, value }) => (
                    <div key={label} className="text-center">
                      <div className="text-base font-bold">{value}</div>
                      <div className="text-xs text-muted-foreground">{label}</div>
                    </div>
                  ))}
                </div>

                {campaign.budget != null && (
                  <div className="mt-4 pt-4 border-t border-border">
                    <div className="flex items-center justify-between text-xs text-muted-foreground mb-1.5">
                      <span>Budget utilization</span>
                      <span>${campaign.spent != null ? Number(campaign.spent).toFixed(0) : 0} / ${Number(campaign.budget).toFixed(0)}</span>
                    </div>
                    <div className="h-1.5 bg-secondary rounded-full overflow-hidden">
                      <div
                        className="h-full bg-primary rounded-full transition-all"
                        style={{ width: `${Math.min(100, (Number(campaign.spent ?? 0) / Number(campaign.budget)) * 100)}%` }}
                      />
                    </div>
                  </div>
                )}

                <AutonomousRecommendationBanner
                  recommendation={recommendations.get((campaign as { externalId?: string | null }).externalId ?? "")}
                />

                {(campaign as { source?: string }).source === "google_ads" || (campaign as { source?: string }).source === "meta" ? (
                  <div className="mt-4 pt-4 border-t border-border flex items-center justify-between gap-4">
                    <div>
                      <div className="text-sm font-medium flex items-center gap-1.5">
                        <Bot className="h-3.5 w-3.5 text-primary" /> Optimization recommendations
                      </div>
                      <div className="text-xs text-muted-foreground mt-0.5">
                        {campaign.autonomousOptimization ? "AI recommends budget/status changes within guardrails - you approve each change" : "Off - you control all changes"}
                      </div>
                    </div>
                    <button
                      onClick={() => toggleAutonomous(campaign.id, !campaign.autonomousOptimization)}
                      disabled={updateCampaign.isPending}
                      className={`relative h-6 w-11 rounded-full transition-colors shrink-0 ${campaign.autonomousOptimization ? "bg-primary" : "bg-secondary border border-border"}`}
                      aria-label="Toggle optimization recommendations"
                    >
                      <span className={`absolute top-1 h-4 w-4 rounded-full bg-white shadow transition-all ${campaign.autonomousOptimization ? "left-6" : "left-1"}`} />
                    </button>
                  </div>
                ) : null}

                {(campaign as { source?: string }).source === "google_ads" && (
                  <GoogleAdsCampaignActions
                    projectId={projectId}
                    campaign={campaign as GoogleCampaign}
                    onChanged={() => void queryClient.invalidateQueries({ queryKey: getListCampaignsQueryKey(projectId) })}
                  />
                )}
                {(campaign as { source?: string }).source === "meta" && (
                  <MetaAdsCampaignActions
                    projectId={projectId}
                    campaign={campaign as MetaCampaign}
                    onChanged={() => void queryClient.invalidateQueries({ queryKey: getListCampaignsQueryKey(projectId) })}
                  />
                )}
              </motion.div>
            ))}
          </AnimatePresence>
        </div>
      ) : (
        <div className="flex flex-col items-center justify-center py-32 text-center">
          <Target className="h-16 w-16 text-primary/30 mb-6" />
          <h2 className="text-2xl font-bold mb-3">No Campaigns Yet</h2>
          <p className="text-muted-foreground mb-8 max-w-sm">Connect Google Ads to import real campaigns, or create one manually.</p>
          <button onClick={() => setShowModal(true)} className="flex items-center gap-2 bg-primary text-primary-foreground font-bold px-6 py-3 rounded-xl">
            <Plus className="h-4 w-4" /> Create First Campaign
          </button>
        </div>
      )}

      {publishTarget && (publishTarget.platform === "google" ? (
        <PublishGoogleAdsModal
          projectId={projectId}
          isConnected={!!googleStatusQuery.data?.connected}
          initial={publishTarget.seed}
          onClose={() => setPublishTarget(null)}
          onPublished={() => void queryClient.invalidateQueries({ queryKey: getListCampaignsQueryKey(projectId) })}
        />
      ) : (
        <PublishMetaAdsModal
          projectId={projectId}
          isConnected={!!metaStatusQuery.data?.connected}
          initial={publishTarget.seed}
          onClose={() => setPublishTarget(null)}
          onPublished={() => void queryClient.invalidateQueries({ queryKey: getListCampaignsQueryKey(projectId) })}
        />
      ))}

      {showModal && <NewCampaignModal projectId={projectId} onClose={() => setShowModal(false)} />}
      {showActivity && <AuditHistoryModal projectId={projectId} onClose={() => setShowActivity(false)} />}
      <AnimatePresence>
        {showBuilder && (
          canUseBuilder ? (
            <AICampaignBuilderModal
              projectId={projectId}
              initialGoal={builderSeed?.goal}
              initialTheme={builderSeed?.theme}
              initialChannels={builderSeed?.channels}
              onClose={() => { setShowBuilder(false); setBuilderSeed(null); }}
              onBuilt={() => {
                void queryClient.invalidateQueries({ queryKey: getListCampaignsQueryKey(projectId) });
                setShowBuilder(false);
                setBuilderSeed(null);
              }}
            />
          ) : (
            <div
              className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm"
              onClick={() => setShowBuilder(false)}
            >
              <div className="w-full max-w-md" onClick={(e) => e.stopPropagation()}>
                <TrialGate
                  featureName="AI Campaign Builder"
                  description="Included on Get-Going and higher. Generate a coordinated campaign across social, email, and ads in one shot."
                />
              </div>
            </div>
          )
        )}
      </AnimatePresence>
    </div>
  );
}
