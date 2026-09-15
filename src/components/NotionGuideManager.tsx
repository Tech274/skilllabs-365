import { useCallback, useEffect, useState } from "react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Separator } from "@/components/ui/separator";
import { AlertTriangle, BookOpen, CheckCircle2, Link2, Loader2, RefreshCw, Search, Unlink } from "lucide-react";
import { toast } from "@/hooks/use-toast";
import { EmptyState } from "@/components/EmptyState";
import { LabGuideView } from "@/components/LabGuideView";
import { GUIDE_FORMAT_HINT, type GuideIssue } from "@/lib/lab-guide-format";
import {
  connectNotion,
  deleteGuide,
  fetchGuide,
  notionDisconnect,
  notionImport,
  notionSearch,
  notionStatus,
  setGuideStatus,
  type LabGuideBundle,
  type NotionPageSummary,
} from "@/lib/lab-guides";

interface Props {
  accessTemplateId?: string;
  labTemplateId?: string;
}

const errorMessage = (error: unknown) =>
  error instanceof Error ? error.message : "Something went wrong. Please try again.";

export function NotionGuideManager({ accessTemplateId, labTemplateId }: Props) {
  const [status, setStatus] = useState<{ configured: boolean; connected: boolean } | null>(null);
  const [bundle, setBundle] = useState<LabGuideBundle | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [query, setQuery] = useState("");
  const [pages, setPages] = useState<NotionPageSummary[] | null>(null);
  const [issues, setIssues] = useState<GuideIssue[] | null>(null);

  const target = { accessTemplateId, labTemplateId };

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [s, b] = await Promise.all([
        notionStatus().catch(() => ({ configured: false, connected: false })),
        fetchGuide({ accessTemplateId, labTemplateId }),
      ]);
      setStatus(s);
      setBundle(b);
      setIssues(b?.guide.validation_report ?? null);
    } catch (error) {
      toast({ title: "Could not load the guide", description: errorMessage(error), variant: "destructive" });
    } finally {
      setLoading(false);
    }
  }, [accessTemplateId, labTemplateId]);

  useEffect(() => {
    void load();
  }, [load]);

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    try {
      await fn();
    } catch (error) {
      toast({ title: "Notion", description: errorMessage(error), variant: "destructive" });
    } finally {
      setBusy(false);
    }
  };

  const onConnect = () =>
    run(async () => {
      await connectNotion();
      toast({ title: "Connected to Notion" });
      await load();
    });

  const onDisconnect = () =>
    run(async () => {
      await notionDisconnect();
      toast({ title: "Disconnected from Notion", description: "Guides already imported keep working." });
      await load();
    });

  const onSearch = () =>
    run(async () => {
      const { pages } = await notionSearch(query);
      setPages(pages);
      if (!pages.length) {
        toast({
          title: "No pages found",
          description: "Only pages you shared with the integration during sign-in are visible.",
        });
      }
    });

  const onImport = (pageId: string) =>
    run(async () => {
      const result = await notionImport(pageId, target);
      setIssues(result.issues);
      await load();
      toast({
        title: result.issues.length ? "Imported with problems" : "Guide imported",
        description: result.issues.length
          ? `${result.issues.length} formatting problem(s) — the guide stays unpublished until they are fixed.`
          : `${result.steps} step(s) imported and published.`,
        variant: result.issues.length ? "destructive" : undefined,
      });
    });

  const onRemove = () =>
    run(async () => {
      if (!bundle) return;
      await deleteGuide(bundle.guide.id);
      setBundle(null);
      setIssues(null);
      toast({ title: "Guide removed" });
    });

  const onTogglePublish = () =>
    run(async () => {
      if (!bundle) return;
      const next = bundle.guide.status === "published" ? "draft" : "published";
      if (next === "published" && (bundle.guide.validation_report?.length ?? 0) > 0) {
        toast({
          title: "Fix the formatting first",
          description: "The page is missing required sections, so it cannot be shown to learners.",
          variant: "destructive",
        });
        return;
      }
      await setGuideStatus(bundle.guide.id, next);
      await load();
    });

  if (loading) {
    return (
      <div className="flex items-center gap-2 py-10 text-sm text-muted-foreground">
        <Loader2 className="h-4 w-4 animate-spin" /> Loading guide\u2026
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            <BookOpen className="h-4 w-4 text-primary" /> Guided content from Notion
          </CardTitle>
          <CardDescription>
            Write the lab guide as a Notion page, then import it here. Learners see it on the lab page and beside
            their running lab.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {!status?.configured && (
            <Alert>
              <AlertTriangle className="h-4 w-4" />
              <AlertTitle>Notion is not switched on yet</AlertTitle>
              <AlertDescription>
                An administrator needs to set up the Notion connection for this workspace before instructors can link
                their own Notion account. Everything else on this page already works once that is done.
              </AlertDescription>
            </Alert>
          )}

          <div className="flex flex-wrap items-center gap-2">
            {status?.connected ? (
              <>
                <Badge variant="secondary" className="gap-1">
                  <CheckCircle2 className="h-3 w-3" /> Your Notion account is connected
                </Badge>
                <Button variant="outline" size="sm" onClick={onDisconnect} disabled={busy}>
                  <Unlink className="mr-2 h-3.5 w-3.5" /> Disconnect
                </Button>
              </>
            ) : (
              <Button size="sm" onClick={onConnect} disabled={busy || !status?.configured}>
                <Link2 className="mr-2 h-3.5 w-3.5" /> Connect Notion
              </Button>
            )}
          </div>

          {status?.connected && (
            <>
              <Separator />
              <div className="flex gap-2">
                <Input
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  onKeyDown={(e) => e.key === "Enter" && onSearch()}
                  placeholder="Search your Notion pages"
                />
                <Button variant="outline" onClick={onSearch} disabled={busy}>
                  <Search className="mr-2 h-3.5 w-3.5" /> Search
                </Button>
              </div>

              {pages && pages.length > 0 && (
                <ul className="divide-y divide-border rounded-md border border-border">
                  {pages.map((page) => (
                    <li key={page.id} className="flex items-center justify-between gap-3 p-3">
                      <div className="min-w-0">
                        <p className="truncate text-sm font-medium">{page.title}</p>
                        {page.last_edited_time && (
                          <p className="text-xs text-muted-foreground">
                            Edited {new Date(page.last_edited_time).toLocaleString()}
                          </p>
                        )}
                      </div>
                      <Button size="sm" variant="secondary" onClick={() => onImport(page.id)} disabled={busy}>
                        Import
                      </Button>
                    </li>
                  ))}
                </ul>
              )}

              <p className="whitespace-pre-line text-xs text-muted-foreground">
                Expected page layout:{"\n"}{GUIDE_FORMAT_HINT}
              </p>
            </>
          )}
        </CardContent>
      </Card>

      {issues && issues.length > 0 && (
        <Alert variant="destructive">
          <AlertTriangle className="h-4 w-4" />
          <AlertTitle>This page does not match the required format</AlertTitle>
          <AlertDescription>
            <ul className="mt-1 list-disc space-y-1 pl-5">
              {issues.map((issue, i) => <li key={i}>{issue.message}</li>)}
            </ul>
          </AlertDescription>
        </Alert>
      )}

      {bundle ? (
        <Card>
          <CardHeader className="flex flex-row items-start justify-between gap-3 space-y-0">
            <div>
              <CardTitle className="text-base">Imported guide</CardTitle>
              <CardDescription>
                {bundle.guide.imported_at
                  ? `Last imported ${new Date(bundle.guide.imported_at).toLocaleString()}`
                  : "Not imported yet"}
                {bundle.guide.source_page_url && (
                  <>
                    {" \u00b7 "}
                    <a
                      href={bundle.guide.source_page_url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="text-primary hover:underline"
                    >
                      Open in Notion
                    </a>
                  </>
                )}
              </CardDescription>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Badge variant={bundle.guide.status === "published" ? "secondary" : "outline"}>
                {bundle.guide.status === "published" ? "Visible to learners" : "Hidden"}
              </Badge>
              {bundle.guide.source_page_id && status?.connected && (
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => onImport(bundle.guide.source_page_id!)}
                  disabled={busy}
                >
                  <RefreshCw className="mr-2 h-3.5 w-3.5" /> Re-import
                </Button>
              )}
              <Button size="sm" variant="outline" onClick={onTogglePublish} disabled={busy}>
                {bundle.guide.status === "published" ? "Hide" : "Show to learners"}
              </Button>
              <Button size="sm" variant="ghost" onClick={onRemove} disabled={busy}>
                Remove
              </Button>
            </div>
          </CardHeader>
          <CardContent>
            <LabGuideView bundle={bundle} />
          </CardContent>
        </Card>
      ) : (
        <EmptyState
          icon={BookOpen}
          title="No guide yet"
          description="Connect Notion and import a page to give learners step-by-step instructions for this lab."
        />
      )}
    </div>
  );
}

export default NotionGuideManager;
