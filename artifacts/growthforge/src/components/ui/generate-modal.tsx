import { useState, useEffect } from "react";
import { AnimatePresence, motion } from "framer-motion";
import { X, Globe, Loader2, Check, AlertCircle, Sparkles, Languages } from "lucide-react";
import { isUpgradeError } from "@/lib/plan-access";
import { TrialGate } from "@/components/ui/trial-gate";

const LOCALE_OPTIONS = [
  { value: "en",    flag: "🌐", label: "English" },
  { value: "es-MX", flag: "🇲🇽", label: "Spanish - Mexico" },
  { value: "de-DE", flag: "🇩🇪", label: "German - Germany" },
  { value: "fr-FR", flag: "🇫🇷", label: "French - France" },
  { value: "pt-BR", flag: "🇧🇷", label: "Portuguese - Brazil" },
];

interface GenerateModalProps {
  isOpen: boolean;
  onClose: () => void;
  title: string;
  subtitle?: string;
  defaultWebsiteUrl?: string;
  useProjectContext?: boolean;
  instructionsPlaceholder?: string;
  sampleScriptField?: boolean;
  processingSteps: string[];
  onSubmit: (websiteUrl: string, instructions: string, locale: string, sampleScript: string) => Promise<void>;
  ctaLabel?: string;
  /**
   * BCP-47 locale code auto-detected from the project's website URL during
   * onboarding (e.g. "es-MX", "de-DE"). When provided and matched to a
   * supported locale option, the dropdown is pre-selected and the user sees
   * an "auto-detected" badge. They can still override it manually.
   */
  detectedLocale?: string;
  /** When provided, the selected output language is persisted as the project default. */
  projectId?: number | string;
  /**
   * When set, the modal opens on the upgrade CTA instead of the generate form.
   * Used when the user has already exhausted trial/plan quota for this feature.
   */
  lockedMessage?: string | null;
}

type Phase = "form" | "loading" | "success" | "error" | "upgrade";

const STEP_DURATION = 1100;

const DEFAULT_PLACEHOLDER = `Examples:
* Focus on SEO
* Analyze competitors
* Generate LinkedIn content
* Create email campaign`;

export default function GenerateModal({
  isOpen,
  onClose,
  title,
  subtitle,
  defaultWebsiteUrl = "",
  useProjectContext = false,
  instructionsPlaceholder,
  sampleScriptField = false,
  processingSteps,
  onSubmit,
  ctaLabel = "Generate",
  detectedLocale,
  projectId,
  lockedMessage,
}: GenerateModalProps) {
  const [phase, setPhase] = useState<Phase>("form");
  const [websiteUrl, setWebsiteUrl] = useState(defaultWebsiteUrl);
  const [instructions, setInstructions] = useState("");
  const [sampleScript, setSampleScript] = useState("");
  const [currentStep, setCurrentStep] = useState(0);
  const [errorMsg, setErrorMsg] = useState("");
  const [saveAsDefault, setSaveAsDefault] = useState(true);

  // Resolve the persisted/detected locale to a supported option value, or "en".
  // We check against LOCALE_OPTIONS so unsupported codes don't produce a
  // dangling <select> value that looks selected but renders nothing.
  const resolvedDetectedLocale =
    detectedLocale && LOCALE_OPTIONS.some(o => o.value === detectedLocale)
      ? detectedLocale
      : "en";

  const [locale, setLocale] = useState(resolvedDetectedLocale);
  // Track whether the current locale value came from auto-detection so we can
  // show the badge. If the user manually changes it, the badge disappears.
  const [localeIsAutoDetected, setLocaleIsAutoDetected] = useState(
    resolvedDetectedLocale !== "en" && Boolean(detectedLocale),
  );

  useEffect(() => {
    if (isOpen) {
      setWebsiteUrl(defaultWebsiteUrl);
      setInstructions("");
      setSampleScript("");
      setLocale(resolvedDetectedLocale);
      setLocaleIsAutoDetected(resolvedDetectedLocale !== "en" && Boolean(detectedLocale));
      setSaveAsDefault(true);
      setCurrentStep(0);
      if (lockedMessage) {
        setPhase("upgrade");
        setErrorMsg(lockedMessage);
      } else {
        setPhase("form");
        setErrorMsg("");
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, defaultWebsiteUrl, detectedLocale, lockedMessage]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!useProjectContext && !websiteUrl.trim()) return;

    setPhase("loading");
    setCurrentStep(0);

    let stepIdx = 0;
    const interval = setInterval(() => {
      stepIdx++;
      if (stepIdx < processingSteps.length) {
        setCurrentStep(stepIdx);
      }
    }, STEP_DURATION);

    try {
      // Set the active project language for this generation. When the user
      // unchecked "Save as project default", restore the previous language
      // afterward so this is a true one-time override.
      if (projectId) {
        try {
          const res = await fetch(`/api/projects/${projectId}/output-language`, {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            credentials: "include",
            body: JSON.stringify({ outputLanguage: locale }),
          });
          if (!res.ok) console.warn("Could not set output language for generation", res.status);
        } catch {
          // Non-fatal: endpoints that accept targetLocale still use the explicit locale.
        }
      }
      try {
        await Promise.all([
          onSubmit(websiteUrl.trim(), instructions, locale, sampleScript),
          new Promise<void>((r) => setTimeout(r, processingSteps.length * STEP_DURATION)),
        ]);
      } finally {
        if (projectId && !saveAsDefault && locale !== resolvedDetectedLocale) {
          try {
            await fetch(`/api/projects/${projectId}/output-language`, {
              method: "PATCH",
              headers: { "Content-Type": "application/json" },
              credentials: "include",
              body: JSON.stringify({ outputLanguage: resolvedDetectedLocale }),
            });
          } catch {
            console.warn("Could not restore previous project output language");
          }
        }
      }
      clearInterval(interval);
      setCurrentStep(processingSteps.length - 1);
      setPhase("success");
      setTimeout(onClose, 1800);
    } catch (err: unknown) {
      clearInterval(interval);
      let msg = "Generation failed. Please try again.";
      if (err instanceof Error) {
        // Strip the "HTTP NNN StatusText: " prefix that ApiError prepends
        msg = err.message.replace(/^HTTP \d+[^:]*:\s*/i, "").trim() || msg;
      }
      setErrorMsg(msg);
      setPhase(isUpgradeError(msg) ? "upgrade" : "error");
    }
  };

  const canClose = phase !== "loading";

  return (
    <AnimatePresence>
      {isOpen && (
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          className="fixed inset-0 bg-black/75 backdrop-blur-sm z-50 flex items-center justify-center p-4"
          onClick={(e) => {
            if (e.target === e.currentTarget && canClose) onClose();
          }}
        >
          <motion.div
            initial={{ opacity: 0, scale: 0.96, y: 16 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.96, y: 16 }}
            transition={{ type: "spring", duration: 0.3, bounce: 0.2 }}
            className="w-full max-w-md max-h-[92vh] overflow-y-auto bg-card border border-border rounded-2xl shadow-2xl shadow-black/40"
          >
            <div className="flex items-center justify-between px-6 pt-5 pb-4 border-b border-border">
              <div>
                <h2 className="font-black text-lg tracking-tight">{title}</h2>
                {subtitle && (
                  <p className="text-xs text-muted-foreground mt-0.5">{subtitle}</p>
                )}
              </div>
              {canClose && (
                <button
                  onClick={onClose}
                  className="p-1.5 rounded-lg hover:bg-secondary transition-colors text-muted-foreground hover:text-foreground"
                >
                  <X className="h-4 w-4" />
                </button>
              )}
            </div>

            {phase === "form" && (
              <form onSubmit={handleSubmit} className="p-6 space-y-4">
                {!useProjectContext && <div>
                  <label className="text-xs font-semibold text-muted-foreground uppercase tracking-wider mb-1.5 block">
                    Website URL
                  </label>
                  <div className="relative">
                    <Globe className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground pointer-events-none" />
                    <input
                      type="text"
                      value={websiteUrl}
                      onChange={(e) => setWebsiteUrl(e.target.value)}
                      placeholder="https://yourbusiness.com"
                      className="w-full bg-secondary border border-border rounded-xl pl-9 pr-4 py-2.5 text-sm text-foreground placeholder:text-muted-foreground/40 focus:outline-none focus:ring-2 focus:ring-primary/50"
                      required
                    />
                  </div>
                </div>}

                <div>
                  <div className="flex items-center gap-2 mb-1.5">
                    <label className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">
                      Instructions
                    </label>
                    <span className="text-[10px] text-muted-foreground/50 font-normal">Optional</span>
                  </div>
                  <textarea
                    value={instructions}
                    onChange={(e) => setInstructions(e.target.value)}
                    placeholder={instructionsPlaceholder ?? DEFAULT_PLACEHOLDER}
                    rows={4}
                    className="w-full bg-secondary border border-border rounded-xl px-4 py-3 text-sm text-foreground placeholder:text-muted-foreground/40 focus:outline-none focus:ring-2 focus:ring-primary/50 resize-none leading-relaxed"
                  />
                </div>

                {sampleScriptField && (
                  <div>
                    <div className="flex items-center gap-2 mb-1.5">
                      <label className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">
                        Sample script / creative brief
                      </label>
                      <span className="text-[10px] text-muted-foreground/50 font-normal">Optional</span>
                    </div>
                    <textarea
                      aria-label="Sample script or creative brief"
                      value={sampleScript}
                      onChange={(e) => setSampleScript(e.target.value)}
                      placeholder="Paste your sample script or detailed brief. The writer should follow your scene structure, key dialogue, timing, language, and CTA, then build on it with cinematic direction."
                      rows={5}
                      maxLength={12000}
                      className="w-full bg-secondary border border-border rounded-xl px-4 py-3 text-sm text-foreground placeholder:text-muted-foreground/40 focus:outline-none focus:ring-2 focus:ring-primary/50 resize-y leading-relaxed"
                    />
                    <p className="text-[10px] text-muted-foreground/60 mt-1">Your scenes and key lines guide the generated brief; added cinematic direction should build on them, not replace them.</p>
                  </div>
                )}

                <div>
                  <div className="flex items-center gap-2 mb-1.5">
                    <Languages className="h-3 w-3 text-muted-foreground" />
                    <label className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">
                      Output Language
                    </label>
                  </div>
                  <select
                    value={locale}
                    onChange={(e) => {
                      setLocale(e.target.value);
                      setLocaleIsAutoDetected(false);
                    }}
                    className="w-full bg-secondary border border-border rounded-xl px-4 py-2.5 text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-primary/50"
                  >
                    {LOCALE_OPTIONS.map(opt => (
                      <option key={opt.value} value={opt.value}>
                        {opt.flag}  {opt.label}
                      </option>
                    ))}
                  </select>
                  {localeIsAutoDetected && locale ? (
                    <p className="text-[10px] text-primary/70 mt-1 pl-1 flex items-center gap-1">
                      <span>✦</span>
                      Auto-detected from your website - change it above if needed.
                    </p>
                  ) : locale ? (
                    <p className="text-[10px] text-muted-foreground/60 mt-1 pl-1">
                      All generated content will be written in {LOCALE_OPTIONS.find(o => o.value === locale)?.label.split(" - ")[0]}, using regional tone, idioms, and SEO patterns for that market.
                    </p>
                  ) : null}
                  {projectId && (
                    <label className="mt-2 flex items-start gap-2 pl-1 text-[11px] text-muted-foreground cursor-pointer">
                      <input
                        type="checkbox"
                        checked={saveAsDefault}
                        onChange={(e) => setSaveAsDefault(e.target.checked)}
                        className="mt-0.5 h-3.5 w-3.5 accent-primary"
                      />
                      <span>
                        Save this language as the project default
                        <span className="block text-[10px] text-muted-foreground/60">
                          Uncheck for a one-time override; future generations keep the current project language.
                        </span>
                      </span>
                    </label>
                  )}
                </div>

                <button
                  type="submit"
                  className="w-full flex items-center justify-center gap-2 bg-primary hover:bg-primary/90 text-primary-foreground font-bold py-3 rounded-xl text-sm transition-colors shadow-lg shadow-primary/20"
                >
                  <Sparkles className="h-4 w-4" />
                  {ctaLabel}
                </button>
              </form>
            )}

            {phase === "loading" && (
              <div className="p-6">
                <div className="space-y-3 mb-5">
                  {processingSteps.map((step, i) => {
                    const isDone = i < currentStep;
                    const isRunning = i === currentStep;
                    return (
                      <motion.div
                        key={i}
                        initial={{ opacity: 0, x: -8 }}
                        animate={{
                          opacity: isDone || isRunning ? 1 : 0.25,
                          x: 0,
                        }}
                        transition={{ delay: i * 0.08, duration: 0.3 }}
                        className="flex items-center gap-3"
                      >
                        <div className="shrink-0 h-5 w-5 flex items-center justify-center">
                          {isDone ? (
                            <motion.div
                              initial={{ scale: 0 }}
                              animate={{ scale: 1 }}
                              transition={{ type: "spring", bounce: 0.5 }}
                              className="h-5 w-5 rounded-full bg-primary/20 flex items-center justify-center"
                            >
                              <Check className="h-3 w-3 text-primary" />
                            </motion.div>
                          ) : isRunning ? (
                            <div className="h-5 w-5 rounded-full bg-primary/10 flex items-center justify-center">
                              <Loader2 className="h-3 w-3 text-primary animate-spin" />
                            </div>
                          ) : (
                            <div className="h-5 w-5 rounded-full border border-border/40" />
                          )}
                        </div>
                        <span
                          className={`text-sm ${
                            isDone
                              ? "text-foreground/80"
                              : isRunning
                              ? "text-foreground font-medium"
                              : "text-muted-foreground/40"
                          }`}
                        >
                          {step}
                        </span>
                      </motion.div>
                    );
                  })}
                </div>

                <div className="h-1 bg-secondary rounded-full overflow-hidden">
                  <motion.div
                    animate={{
                      width: `${((currentStep + 1) / processingSteps.length) * 100}%`,
                    }}
                    transition={{ duration: 0.8, ease: "easeOut" }}
                    className="h-full bg-primary rounded-full"
                    style={{ boxShadow: "0 0 8px var(--color-primary)" }}
                  />
                </div>
              </div>
            )}

            {phase === "success" && (
              <motion.div
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                className="p-8 flex flex-col items-center text-center"
              >
                <motion.div
                  initial={{ scale: 0 }}
                  animate={{ scale: 1 }}
                  transition={{ type: "spring", bounce: 0.5, delay: 0.1 }}
                  className="h-16 w-16 rounded-full bg-primary/20 flex items-center justify-center mb-4"
                >
                  <Check className="h-8 w-8 text-primary" />
                </motion.div>
                <h3 className="font-black text-xl mb-1">All done!</h3>
                <p className="text-sm text-muted-foreground">Content saved to your project.</p>
              </motion.div>
            )}

            {phase === "upgrade" && (
              <div className="p-6">
                <TrialGate
                  featureName="Upgrade to Unlock"
                  description={errorMsg || "This feature isn't included in your current plan. Upgrade to keep generating."}
                />
              </div>
            )}

            {phase === "error" && (
              <div className="p-6 flex flex-col items-center text-center">
                <div className="h-12 w-12 rounded-full bg-destructive/20 flex items-center justify-center mb-4">
                  <AlertCircle className="h-6 w-6 text-rose-400" />
                </div>
                <h3 className="font-bold mb-1">Something went wrong</h3>
                <p className="text-xs text-muted-foreground mb-5 max-w-xs">{errorMsg}</p>
                <button
                  onClick={() => setPhase("form")}
                  className="bg-secondary hover:bg-secondary/80 text-foreground font-bold px-5 py-2.5 rounded-xl text-sm transition-colors"
                >
                  Try Again
                </button>
              </div>
            )}
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
