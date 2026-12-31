import { useState } from "react";
import { useParams } from "wouter";
import {
  useListCompetitors,
  useDiscoverCompetitors,
  useGetCompetitorReport,
  useGenerateCompetitorReport,
  useGetProject,
  getGetProjectQueryKey,
  getListCompetitorsQueryKey,
  getGetCompetitorReportQueryKey,
} from "@workspace/api-client-react";
import { motion } from "framer-motion";
import { useQueryClient } from "@tanstack/react-query";
import { Loader2, Users2, TrendingUp, Globe, FileText, Zap, Download } from "lucide-react";
import GenerateModal from "@/components/ui/generate-modal";
import { useCurrentUser } from "@/hooks/use-current-user";
import { useTrialUsage } from "@/hooks/use-trial-usage";
import { isTrialPlan } from "@/lib/plan-access";

const DISCOVER_STEPS = [
  "Searching competitor landscape...",
  "Crawling competitor websites...",
  "Analyzing messaging strategies...",
  "Identifying market gaps...",
  "Compiling intelligence data...",
];

const REPORT_STEPS = [
  "Processing competitor data...",
  "Analyzing positioning gaps...",
  "Identifying winning strategies...",
  "Mapping differentiation opportunities...",
  "Generating strategic report...",
];

function ScoreBar({ value, color }: { value: number | null | undefined; color: string }) {
  // A missing score means the evidence did not support a judgement. Showing it
  // as 0 would read as a measured "very poor" score, which it is not.
  if (value === null || value === undefined) {
    return <span className="text-xs italic text-muted-foreground">Insufficient evidence</span>;
  }
  return (
    <div className="flex items-center gap-2">
      <div className="flex-1 h-1.5 bg-secondary rounded-full overflow-hidden">
        <motion.div
          initial={{ width: 0 }}
          animate={{ width: `${value}%` }}
          transition={{ duration: 0.8, ease: "easeOut" }}
          className={`h-full rounded-full ${color}`}
        />
      </div>
      <span className="text-xs text-muted-foreground w-8 text-right">{value}</span>
    </div>
  );
}

/** Verification outcome attached by the API (evidence integrity). */
interface CompetitorVerificationFields {
  evidenceStatus?: string | null;
  verificationReason?: string | null;
  correctedFrom?: string | null;
  verifiedAt?: string | null;
  evidenceUrl?: string | null;
  scoreBasis?: string | null;
}

const VERIFIED_STATUSES = new Set(["verified", "verified_corrected"]);

/** Evidence-backed: verified AND the record carries the verification that produced it. */
function isEvidenceBacked(row: CompetitorVerificationFields): boolean {
  return VERIFIED_STATUSES.has(String(row.evidenceStatus ?? "")) && Boolean((row.verificationReason ?? "").trim());
}

function verificationLabel(status: string | null | undefined): { text: string; className: string } {
  switch (status) {
    case "verified":
      return { text: "Verified", className: "bg-emerald-500/10 text-emerald-400 border-emerald-500/30" };
    case "verified_corrected":
      return { text: "Verified (URL corrected)", className: "bg-emerald-500/10 text-emerald-400 border-emerald-500/30" };
    case "parked_domain":
      return { text: "Rejected: parked / for-sale domain", className: "bg-amber-500/10 text-amber-400 border-amber-500/30" };
    case "unrelated_redirect":
      return { text: "Rejected: unrelated redirect", className: "bg-amber-500/10 text-amber-400 border-amber-500/30" };
    case "insufficient_content":
      return { text: "Rejected: insufficient content", className: "bg-amber-500/10 text-amber-400 border-amber-500/30" };
    case "identity_mismatch":
      return { text: "Rejected: company identity not found", className: "bg-amber-500/10 text-amber-400 border-amber-500/30" };
    case "off_topic":
      return { text: "Rejected: not competitive", className: "bg-amber-500/10 text-amber-400 border-amber-500/30" };
    case "unreachable":
      return { text: "Unverified: site unreachable", className: "bg-amber-500/10 text-amber-400 border-amber-500/30" };
    case "blocked":
      return { text: "Unverified: site blocked automated access", className: "bg-amber-500/10 text-amber-400 border-amber-500/30" };
    case "non_html":
      return { text: "Unverified: no readable website page", className: "bg-amber-500/10 text-amber-400 border-amber-500/30" };
    case "invalid_url":
      return { text: "Rejected: invalid URL", className: "bg-amber-500/10 text-amber-400 border-amber-500/30" };
    default:
      return { text: "Not verified", className: "bg-amber-500/10 text-amber-400 border-amber-500/30" };
  }
}

export default function ProjectCompetitors() {
  const params = useParams<{ projectId: string }>();
  const projectId = parseInt(params.projectId, 10);
  const [discoverModalOpen, setDiscoverModalOpen] = useState(false);
  const [reportModalOpen, setReportModalOpen] = useState(false);

  const { data: project } = useGetProject(projectId, { query: { queryKey: getGetProjectQueryKey(projectId), enabled: !!projectId } });
  const { data: competitors, isLoading } = useListCompetitors(projectId, { query: { queryKey: getListCompetitorsQueryKey(projectId), enabled: !!projectId } });
  const { data: report } = useGetCompetitorReport(projectId, { query: { queryKey: getGetCompetitorReportQueryKey(projectId), enabled: !!projectId } });
  const discoverCompetitors = useDiscoverCompetitors();
  const generateReport = useGenerateCompetitorReport();
  const queryClient = useQueryClient();
  const { data: currentUser } = useCurrentUser();
  const { usage } = useTrialUsage(projectId);
  const isTrial = isTrialPlan(project?.plan, currentUser);
  const discoverLockedMessage = isTrial && usage && usage.competitors >= usage.limits.competitors
    ? "You've used your 1 competitor discovery included in the trial. Upgrade to keep scanning the market."
    : null;
  const reportLockedMessage = isTrial && usage && (usage.competitorReports ?? 0) >= (usage.limits.competitorReports ?? 1)
    ? "You've used your 1 competitor report included in the trial. Upgrade to generate more."
    : null;

  const handleDiscover = (_websiteUrl: string, _instructions: string): Promise<void> => {
    return new Promise((resolve, reject) => {
      discoverCompetitors.mutate(
        { id: projectId },
        {
          onSuccess: () => {
            queryClient.invalidateQueries({ queryKey: getListCompetitorsQueryKey(projectId) });
            resolve();
          },
          onError: reject,
        }
      );
    });
  };

  const handleGenerateReport = (_websiteUrl: string, _instructions: string): Promise<void> => {
    return new Promise((resolve, reject) => {
      generateReport.mutate(
        { id: projectId },
        {
          onSuccess: () => {
            queryClient.invalidateQueries({ queryKey: getGetCompetitorReportQueryKey(projectId) });
            resolve();
          },
          onError: reject,
        }
      );
    });
  };

  return (
    <div className="p-4 sm:p-6 md:p-8 w-full">
      <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-4 mb-8">
        <div>
          <h1 className="text-3xl font-black tracking-tight">Competitor Intelligence</h1>
          <p className="text-muted-foreground mt-1">AI-analyzed competitors with strategic insights and positioning opportunities</p>
        </div>
        <div className="flex gap-3 flex-wrap">
          {(report as { marketGaps?: string } | undefined)?.marketGaps && (
            <a
              href={`/api/projects/${projectId}/competitor-report/pdf`}
              download
              className="flex items-center gap-2 bg-secondary hover:bg-secondary/80 border border-border text-foreground font-bold px-4 py-2.5 rounded-xl text-sm transition-colors"
            >
              <Download className="h-4 w-4" />
              Export PDF
            </a>
          )}
          <button
            onClick={() => setReportModalOpen(true)}
            className="flex items-center gap-2 bg-secondary hover:bg-secondary/80 border border-border text-foreground font-bold px-4 py-2.5 rounded-xl text-sm transition-colors"
          >
            <FileText className="h-4 w-4" />
            Generate Report
          </button>
          <button
            onClick={() => setDiscoverModalOpen(true)}
            className="flex items-center gap-2 bg-primary hover:bg-primary/90 text-primary-foreground font-bold px-5 py-2.5 rounded-xl text-sm transition-colors"
          >
            <Zap className="h-4 w-4" />
            Discover Competitors
          </button>
        </div>
      </div>

      {report && (report as { marketGaps?: string; positioningOpportunities?: string; winningHooks?: string }).marketGaps && (
        <motion.div initial={{ opacity: 0, y: 16 }} animate={{ opacity: 1, y: 0 }} className="mb-8 p-6 rounded-xl bg-primary/5 border border-primary/20">
          <h2 className="font-bold mb-4 flex items-center gap-2"><TrendingUp className="h-5 w-5 text-primary" /> Competitive Intelligence Report</h2>
          <div className="grid md:grid-cols-2 gap-4 text-sm">
            <div>
              <div className="text-muted-foreground text-xs uppercase tracking-wider mb-2 font-semibold">Market Gaps</div>
              <p className="text-foreground leading-relaxed">{(report as { marketGaps?: string }).marketGaps}</p>
            </div>
            <div>
              <div className="text-muted-foreground text-xs uppercase tracking-wider mb-2 font-semibold">Positioning Opportunities</div>
              <p className="text-foreground leading-relaxed">{(report as { positioningOpportunities?: string }).positioningOpportunities}</p>
            </div>
            <div>
              <div className="text-muted-foreground text-xs uppercase tracking-wider mb-2 font-semibold">Winning Hooks</div>
              <p className="text-foreground leading-relaxed">{(report as { winningHooks?: string }).winningHooks}</p>
            </div>
          </div>
        </motion.div>
      )}

      {isLoading ? (
        <div className="flex items-center justify-center py-32"><Loader2 className="h-8 w-8 animate-spin text-primary" /></div>
      ) : competitors && competitors.length > 0 ? (
        <div className="space-y-4">
          {competitors.length > 0 && (() => {
            const rows = competitors as unknown as CompetitorVerificationFields[];
            const verified = rows.filter((c) => isEvidenceBacked(c)).length;
            const unverified = rows.length - verified;
            return (
              <div className="p-4 rounded-xl border border-border bg-card text-xs text-muted-foreground">
                <span className="font-semibold text-foreground">{verified} verified</span> against a live website
                {unverified > 0 && (
                  <>
                    {" "}· <span className="font-semibold text-amber-400">{unverified} could not be verified</span> - no
                    findings or scores are reported for those candidates
                  </>
                )}
                . Scores are AI qualitative estimates, never measured performance; unavailable scores read
                &ldquo;Insufficient evidence&rdquo;.
              </div>
            );
          })()}
          {competitors.map((competitor, i) => (
            <motion.div
              key={competitor.id}
              initial={{ opacity: 0, y: 20 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ delay: i * 0.07 }}
              className="p-6 rounded-xl bg-card border border-border hover:border-border/80 transition-colors"
            >
              <div className="flex items-start gap-4 mb-4">
                <div className="h-10 w-10 rounded-xl bg-secondary flex items-center justify-center shrink-0">
                  <Globe className="h-5 w-5 text-muted-foreground" />
                </div>
                {(() => {
                  const v = competitor as unknown as CompetitorVerificationFields;
                  const verified = isEvidenceBacked(v);
                  const label = verificationLabel(v.evidenceStatus);
                  return (
                    <div className="flex-1 min-w-0">
                      <div className="flex flex-wrap items-center gap-3 mb-1">
                        <h3 className="font-bold text-lg">{competitor.name}</h3>
                        <span className={`text-[11px] font-semibold px-2 py-0.5 rounded-full border ${label.className}`}>
                          {label.text}
                        </span>
                      </div>
                      <a
                        href={verified ? (v.evidenceUrl ?? competitor.websiteUrl) : competitor.websiteUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="text-xs text-primary hover:underline"
                      >
                        {verified ? (v.evidenceUrl ?? competitor.websiteUrl) : competitor.websiteUrl}
                      </a>
                      {v.correctedFrom && (
                        <p className="text-[11px] text-muted-foreground mt-1">
                          Corrected from candidate URL <span className="line-through">{v.correctedFrom}</span>
                        </p>
                      )}
                      {v.verificationReason && (
                        <p className="text-[11px] text-muted-foreground mt-1">
                          <span className="font-semibold">Verification:</span> {v.verificationReason}
                          {v.verifiedAt ? ` (retrieved ${new Date(v.verifiedAt).toLocaleDateString()})` : ""}
                        </p>
                      )}
                      {v.scoreBasis && verified && (
                        <p className="text-[11px] italic text-muted-foreground mt-1">{v.scoreBasis}</p>
                      )}
                      {!verified && (
                        <p className="text-[11px] text-amber-400 mt-2">
                          No competitive findings are reported for this candidate: its website evidence could not be
                          confirmed, so nothing here is presented as fact.
                        </p>
                      )}
                      {competitor.description && <p className="text-sm text-muted-foreground mt-2 leading-relaxed">{competitor.description}</p>}
                    </div>
                  );
                })()}
              </div>

              <div className="grid md:grid-cols-3 gap-4 mb-4">
                <div>
                  <div className="text-xs text-muted-foreground mb-2 font-medium uppercase tracking-wider">Hook Strength</div>
                  <ScoreBar value={competitor.hookStrength} color="bg-violet-500" />
                </div>
                <div>
                  <div className="text-xs text-muted-foreground mb-2 font-medium uppercase tracking-wider">Conversion Potential</div>
                  <ScoreBar value={competitor.conversionPotential} color="bg-cyan-500" />
                </div>
                <div>
                  <div className="text-xs text-muted-foreground mb-2 font-medium uppercase tracking-wider">Differentiation Score</div>
                  <ScoreBar value={competitor.differentiationScore} color="bg-emerald-500" />
                </div>
              </div>

              <div className="grid md:grid-cols-3 gap-4 text-xs">
                {competitor.strengths && (
                  <div>
                    <div className="text-emerald-400 font-semibold mb-1">Strengths</div>
                    <p className="text-muted-foreground leading-relaxed">{competitor.strengths}</p>
                  </div>
                )}
                {competitor.weaknesses && (
                  <div>
                    <div className="text-rose-400 font-semibold mb-1">Weaknesses</div>
                    <p className="text-muted-foreground leading-relaxed">{competitor.weaknesses}</p>
                  </div>
                )}
                {competitor.marketGaps && (
                  <div>
                    <div className="text-primary font-semibold mb-1">Market Gaps</div>
                    <p className="text-muted-foreground leading-relaxed">{competitor.marketGaps}</p>
                  </div>
                )}
              </div>
            </motion.div>
          ))}
        </div>
      ) : (
        <div className="flex flex-col items-center justify-center py-32 text-center">
          <Users2 className="h-16 w-16 text-primary/30 mb-6" />
          <h2 className="text-2xl font-bold mb-3">No Competitors Tracked Yet</h2>
          <p className="text-muted-foreground mb-8 max-w-sm">Discover your top competitors and get strategic intelligence on their messaging, weaknesses, and market gaps.</p>
          <button onClick={() => setDiscoverModalOpen(true)} className="flex items-center gap-2 bg-primary text-primary-foreground font-bold px-6 py-3 rounded-xl">
            <Zap className="h-4 w-4" /> Discover Competitors
          </button>
        </div>
      )}

      <GenerateModal
        projectId={projectId}
        detectedLocale={((project as { outputLanguage?: string | null } | undefined)?.outputLanguage ?? project?.detectedLocale) ?? undefined}
        isOpen={discoverModalOpen}
        onClose={() => setDiscoverModalOpen(false)}
        title="Discover Competitors"
        subtitle="AI will find and analyze your top competitors' messaging and positioning"
        defaultWebsiteUrl={project?.websiteUrl ?? ""}
        instructionsPlaceholder={`Examples:\n• Focus on direct SaaS competitors\n• Include enterprise alternatives\n• Find niche market players\n• Look for positioning gaps`}
        processingSteps={DISCOVER_STEPS}
        onSubmit={handleDiscover}
        ctaLabel="Discover Competitors"
        lockedMessage={discoverLockedMessage}
      />

      <GenerateModal
        projectId={projectId}
        detectedLocale={((project as { outputLanguage?: string | null } | undefined)?.outputLanguage ?? project?.detectedLocale) ?? undefined}
        isOpen={reportModalOpen}
        onClose={() => setReportModalOpen(false)}
        title="Generate Intelligence Report"
        subtitle="AI will synthesize competitor data into a strategic positioning report"
        defaultWebsiteUrl={project?.websiteUrl ?? ""}
        instructionsPlaceholder={`Examples:\n• Focus on pricing gaps\n• Analyze content strategy differences\n• Identify SEO opportunities\n• Map untapped customer segments`}
        processingSteps={REPORT_STEPS}
        onSubmit={handleGenerateReport}
        ctaLabel="Generate Report"
        lockedMessage={reportLockedMessage}
      />
    </div>
  );
}
