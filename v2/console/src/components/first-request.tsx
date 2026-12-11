import { useState } from "react";
import { Copy, ExternalLink } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Dialog, DialogBody, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useAppSnippet } from "@/lib/queries";
import type { App, AppSnippetExample } from "@/lib/types";

/** Where the docs walk through the first request end to end. */
export const QUICKSTART_URL = "https://docs.appaigateway.com/quickstart/";
/** The Swift package guide: adding it, choosing an auth mode, sending a request. */
const IOS_GUIDE_URL = "https://docs.appaigateway.com/integrate/ios/";

/** The languages an example comes in, in the order they are offered. */
const LANGUAGES = [
  { key: "curl", label: "cURL" },
  { key: "node", label: "Node.js" },
  { key: "python", label: "Python" },
  { key: "swift", label: "Swift" },
] as const;
type Language = (typeof LANGUAGES)[number]["key"];

/** The newest app: the one most likely being set up right now. */
function newestApp(apps: readonly App[]): App | undefined {
  return apps.reduce<App | undefined>((newest, app) => (!newest || app.created_at > newest.created_at ? app : newest), undefined);
}

/** The example's languages that the gateway wrote; none from a gateway too old to write them. */
function languagesOf(example: AppSnippetExample) {
  return LANGUAGES.filter(({ key }) => typeof example[key] === "string");
}

/** Request kinds, most common first: a chat message is the simplest first request. */
const STYLE_ORDER = ["openai-chat", "openai-responses", "anthropic-messages", "gemini-generate", "openai-embeddings", "openai-images", "openai-transcription"];

/**
 * The one example to show: the simplest, most common request. A provider's
 * own sample model over one from the app's settings (which has a caveat), a
 * provider route over a Custom Endpoint, then a chat message over anything else.
 */
function simplest(examples: readonly AppSnippetExample[]): AppSnippetExample | undefined {
  const rank = (example: AppSnippetExample) => {
    const style = STYLE_ORDER.indexOf(example.style);
    return [example.caveat === undefined ? 0 : 1, example.custom_endpoint === undefined ? 0 : 1, style === -1 ? STYLE_ORDER.length : style];
  };
  const before = (a: AppSnippetExample, b: AppSnippetExample) => {
    const [x, y] = [rank(a), rank(b)];
    const at = x.findIndex((value, index) => value !== y[index]);
    return at !== -1 && x[at]! < y[at]!;
  };
  return examples.reduce<AppSnippetExample | undefined>((best, example) => (best === undefined || before(example, best) ? example : best), undefined);
}

/**
 * The Getting started panel's "Show code example": one app's first request,
 * as code to copy and run. A choice of app when there are several, the
 * newest first. Only the simplest request is shown, with the most common
 * model. An app called with a key gets cURL, Node.js and Python; an iOS app
 * gets Swift.
 */
export function FirstRequestDialog({ apps, open, onOpenChange }: { apps: readonly App[]; open: boolean; onOpenChange: (open: boolean) => void }) {
  const [chosen, setChosen] = useState<string | null>(null);
  // Kept across apps, so switching apps keeps the language where the app has it.
  const [language, setLanguage] = useState<Language>("curl");
  const app = apps.find((entry) => entry.id === chosen) ?? newestApp(apps);
  if (app === undefined) return null;
  const ios = app.config.authentication.type === "apple_app_attest";

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-2xl" dismissOnOutsideInteraction aria-describedby={undefined}>
        <DialogHeader>
          <DialogTitle>Send your first request</DialogTitle>
        </DialogHeader>
        <DialogBody className="min-w-0 space-y-4 text-sm">
          {apps.length > 1 ? (
            <div className="flex items-center gap-3">
              <Label htmlFor="first-request-app" className="shrink-0">
                App
              </Label>
              <Select value={app.id} onValueChange={setChosen}>
                <SelectTrigger id="first-request-app" size="sm" className="min-w-0 flex-1 sm:max-w-72">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {apps.map((entry) => (
                    <SelectItem key={entry.id} value={entry.id}>
                      {entry.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          ) : null}
          <FirstRequest appId={app.id} language={language} onLanguage={setLanguage} />
          <p className="text-sm text-muted-foreground">
            <a
              href={ios ? IOS_GUIDE_URL : QUICKSTART_URL}
              target="_blank"
              rel="noreferrer noopener"
              className="inline-flex items-center gap-0.5 underline decoration-border underline-offset-4 transition-colors hover:text-foreground hover:decoration-foreground"
            >
              {ios ? "iOS integration guide" : "Quickstart guide"}
              <ExternalLink className="size-3" />
            </a>
          </p>
        </DialogBody>
        <DialogFooter showCloseButton />
      </DialogContent>
    </Dialog>
  );
}

function FirstRequest({ appId, language, onLanguage }: { appId: string; language: Language; onLanguage: (language: Language) => void }) {
  const snippet = useAppSnippet(appId);
  if (snippet.isPending) return <Skeleton className="h-40 w-full" />;
  if (snippet.isError || !snippet.data) return <p className="text-destructive">Could not load the example request.</p>;
  const example = simplest(snippet.data.examples);
  // With no example, every note, which says why; with one, how to send it, and its own caveat.
  const notes = example === undefined ? snippet.data.notes : (snippet.data.setup ?? snippet.data.notes);

  return (
    <div className="min-w-0 space-y-3">
      {example === undefined ? null : <ExampleCode example={example} language={language} onLanguage={onLanguage} />}
      {notes.length > 0 ? (
        <ul className="space-y-1">
          {notes.map((note) => (
            <li key={note} className="text-xs break-words text-muted-foreground">
              {note}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

function ExampleCode({ example, language, onLanguage }: { example: AppSnippetExample; language: Language; onLanguage: (language: Language) => void }) {
  const offered = languagesOf(example);
  const shown = offered.find(({ key }) => key === language) ?? offered[0];
  // A gateway too old to write code gives only its text.
  const text = shown === undefined ? example.text : example[shown.key]!;
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      toast.success("Copied");
    } catch {
      toast.error("Could not copy. Select the text and copy it manually.");
    }
  };

  return (
    <section aria-label="Example request" className="min-w-0 space-y-2">
      <div className="flex items-center justify-between gap-2">
        {offered.length > 1 ? (
          <Tabs value={shown!.key} onValueChange={(value) => onLanguage(value as Language)}>
            <TabsList>
              {offered.map(({ key, label }) => (
                <TabsTrigger key={key} value={key}>
                  {label}
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>
        ) : (
          <p className="text-xs font-medium">{shown?.label ?? ""}</p>
        )}
        <Button type="button" variant="ghost" size="sm" aria-label="Copy the example" onClick={() => void copy()}>
          <Copy />
          Copy
        </Button>
      </div>
      {/* Plain text beside the code, never part of what is copied. */}
      {example.caveat === undefined ? null : <p className="text-xs text-muted-foreground">{example.caveat}</p>}
      <pre className="max-h-96 overflow-auto rounded-md bg-muted p-3 font-mono text-xs whitespace-pre">{text}</pre>
    </section>
  );
}
