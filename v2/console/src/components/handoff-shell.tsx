import type { ReactNode } from "react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { CardWithLines } from "@/components/under-card";
import { AuthLayout } from "@/pages/auth-shell";

/**
 * Every handoff page's frame: one card with what to do, and under it the
 * lines that say who does it (`SignedInAs`) and in which organization. Used
 * by the pages an agent or the CLI sends a person to: signing in a CLI,
 * connecting an app, entering a provider key, and making or seeing an app key.
 *
 * `title` is either text or a ready `CardTitle`.
 */
export function HandoffShell({ title, lines = null, children }: { title: ReactNode; lines?: ReactNode; children: ReactNode }) {
  return (
    <AuthLayout>
      <div className="w-full max-w-sm space-y-3">
        <CardWithLines
          card={
            <Card className="w-full">
              <CardHeader className="gap-1">
                {typeof title === "string" ? <CardTitle className="break-words">{title}</CardTitle> : title}
              </CardHeader>
              <CardContent className="space-y-4">{children}</CardContent>
            </Card>
          }
          lines={lines}
        />
      </div>
    </AuthLayout>
  );
}

