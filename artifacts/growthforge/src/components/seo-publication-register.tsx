import { useCallback, useEffect, useState } from "react";

/**
 * SEO publication register: for every generated blog post / page / social post
 * it shows the title, destination, publication status, published date, the
 * live URL, and whether that URL was actually verified. Generated content is
 * never shown as published without a recorded URL, and only a successful live
 * check marks it verified.
 */

export interface PublicationEntry {
  key: string;
  id: number;
  kind: "blog_post" | "comparison_page" | "social_post";
  typeLabel: string;
  title: string;
  keyword: string | null;
  intendedDestination: string;
  platform: string | null;
  status: "draft" | "ready_to_publish" | "published" | "verified" | "failed" | "unverified";
  statusLabel: string;
  publishedAt: string | null;
  liveUrl: string | null;
  verified: boolean;
  verifiedAt: string | null;
  verificationNote: string | null;
  indexStatus: "unknown" | "submitted" | "indexed" | "not_indexed";
  indexNote: string;
  indexCheckedAt: string | null;
  autoPublishAvailable: boolean;
  publishInstructions: string;
}

export interface PublicationSummary {
  total: number;
  byStatus: Record<string, number>;
  generated: number;
  published: number;
  verified: number;
  autoPublishAvailable: boolean;
  note: string;
}

const STATUS_CLASS: Record<string, string> = {
  draft: "bg-white/5 text-muted-foreground border-white/10",
  ready_to_publish: "bg-cyan-500/10 text-cyan-300 border-cyan-500/30",
  published: "bg-amber-500/10 text-amber-300 border-amber-500/30",
  verified: "bg-emerald-500/10 text-emerald-300 border-emerald-500/30",
  failed: "bg-red-500/10 text-red-300 border-red-500/30",
  unverified: "bg-orange-500/10 text-orange-300 border-orange-500/30",
};

function shortDate(iso: string | null): string {
  if (!iso) return "-";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "-" : d.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}

export function SeoPublicationRegister({ projectId }: { projectId: number }) {
  const [entries, setEntries] = useState<PublicationEntry[] | null>(null);
  const [summary, setSummary] = useState<PublicationSummary | null>(null);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await fetch(`/api/projects/${projectId}/seo/publications`, { credentials: "include" });
      if (!res.ok) return;
      const json = (await res.json()) as { entries: PublicationEntry[]; summary: PublicationSummary };
      setEntries(json.entries ?? []);
      setSummary(json.summary ?? null);
    } catch {
      /* non-fatal: the register simply stays hidden */
    }
  }, [projectId]);

  useEffect(() => {
    void load();
  }, [load]);

  if (!entries) return null;

  const act = async (entry: PublicationEntry, action: "confirm-url" | "verify", url?: string) => {
    setBusy(entry.key);
    setMessage(null);
    try {
      const res = await fetch(
        `/api/projects/${projectId}/seo/publications/${entry.kind}/${entry.id}/${action}`,
        {
          method: "POST",
          credentials: "include",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(action === "confirm-url" ? { url } : {}),
        },
      );
      const json = (await res.json().catch(() => null)) as { error?: string; note?: string; statusLabel?: string } | null;
      if (!res.ok) {
        setMessage(json?.error ?? "Could not update the publication record.");
      } else if (action === "verify") {
        setMessage(json?.note ?? null);
      } else {
        setMessage(`Recorded URL for "${entry.title.slice(0, 60)}". It is published, not verified yet.`);
      }
    } catch {
      setMessage("Network error - the publication record was not updated.");
    } finally {
      setBusy(null);
      void load();
    }
  };

  return (
    <div className="mt-4">
      <div className="text-xs font-semibold text-muted-foreground uppercase tracking-wider mb-1">
        Content &amp; Publication Register
      </div>
      <p className="text-xs text-muted-foreground mb-3">
        Generated content is not the same as published, and published is not the same as verified or indexed.
        {summary ? ` ${summary.generated} generated · ${summary.published} published · ${summary.verified} verified live.` : ""}
      </p>

      {entries.length === 0 ? (
        <div className="text-xs text-muted-foreground border border-dashed border-white/10 rounded-lg p-4">
          Nothing generated yet. Generated blogs, pages and posts will be listed here with their publication proof.
        </div>
      ) : (
        <div className="overflow-x-auto rounded-xl border border-white/10">
          <table className="w-full text-xs">
            <thead className="bg-white/5 text-muted-foreground">
              <tr>
                <th className="text-left font-semibold px-3 py-2">Content</th>
                <th className="text-left font-semibold px-3 py-2">Destination</th>
                <th className="text-left font-semibold px-3 py-2">Status</th>
                <th className="text-left font-semibold px-3 py-2">Published</th>
                <th className="text-left font-semibold px-3 py-2">Live URL / verify</th>
              </tr>
            </thead>
            <tbody>
              {entries.map((e) => (
                <tr key={e.key} className="border-t border-white/10 align-top">
                  <td className="px-3 py-2 max-w-[240px]">
                    <div className="font-semibold text-foreground break-words">{e.title}</div>
                    <div className="text-muted-foreground">
                      {e.typeLabel}{e.keyword ? ` · ${e.keyword}` : ""}
                    </div>
                  </td>
                  <td className="px-3 py-2 break-all">{e.intendedDestination}</td>
                  <td className="px-3 py-2">
                    <span className={`inline-block px-2 py-0.5 rounded-full border text-[11px] font-bold ${STATUS_CLASS[e.status] ?? STATUS_CLASS.draft}`}>
                      {e.statusLabel}
                    </span>
                    {e.verificationNote && (
                      <div className="text-muted-foreground mt-1 max-w-[220px]">{e.verificationNote}</div>
                    )}
                    {e.indexStatus !== "unknown" && (
                      <div className="text-muted-foreground mt-1">{e.indexNote}</div>
                    )}
                  </td>
                  <td className="px-3 py-2 whitespace-nowrap">
                    {shortDate(e.publishedAt)}
                    {e.verifiedAt && <div className="text-emerald-300">verified {shortDate(e.verifiedAt)}</div>}
                  </td>
                  <td className="px-3 py-2 min-w-[220px]">
                    {e.liveUrl ? (
                      <a
                        href={e.liveUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="text-cyan-300 hover:underline break-all"
                      >
                        {e.liveUrl}
                      </a>
                    ) : e.kind === "social_post" ? (
                      <span className="text-muted-foreground">Published through the connected platform</span>
                    ) : (
                      <>
                        <div className="text-muted-foreground mb-1">{e.publishInstructions}</div>
                        <div className="flex gap-1">
                          <input
                            value={drafts[e.key] ?? ""}
                            onChange={(ev) => setDrafts((d) => ({ ...d, [e.key]: ev.target.value }))}
                            placeholder="https://your-site.com/blog/post"
                            className="flex-1 min-w-0 bg-black/30 border border-white/10 rounded px-2 py-1 text-[11px]"
                          />
                          <button
                            type="button"
                            disabled={busy === e.key || !(drafts[e.key] ?? "").trim()}
                            onClick={() => void act(e, "confirm-url", drafts[e.key])}
                            className="px-2 py-1 rounded bg-primary text-primary-foreground font-bold disabled:opacity-50"
                          >
                            Record URL
                          </button>
                        </div>
                      </>
                    )}
                    {e.liveUrl && !e.verified && (
                      <button
                        type="button"
                        disabled={busy === e.key}
                        onClick={() => void act(e, "verify")}
                        className="mt-1 px-2 py-1 rounded border border-white/15 font-bold disabled:opacity-50"
                      >
                        Verify live
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {message && <div className="mt-2 text-xs text-muted-foreground">{message}</div>}
    </div>
  );
}