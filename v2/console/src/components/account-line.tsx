import { useState } from "react";
import { Check } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogBody, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { ROLE_LABELS, shouldShowAccountSwitcher } from "@/lib/permissions";
import type { AccountRole } from "@/lib/types";

interface Account {
  id: string;
  name: string;
  role: AccountRole;
}

/**
 * The selected organization, under an approval card beside who is signed in:
 * the place to see which organization the step acts in, and "Switch" to pick
 * another. When none is selected yet, it offers to choose one instead. Shown
 * only to a person in several organizations, as the console's switcher is
 * (`shouldShowAccountSwitcher`): with one, organizations are never mentioned.
 */
export function AccountLine({
  accounts,
  value,
  onChange,
}: {
  accounts: Account[];
  value: string | null;
  onChange: (id: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const current = accounts.find((account) => account.id === value) ?? null;
  const several = shouldShowAccountSwitcher(accounts.length);
  // One account: named nowhere, as the console's own header does not name it.
  if (!several) return null;

  return (
    <>
      <p className="text-sm text-muted-foreground">
        {current ? "Selected organization " : null}
        {current ? (
          <span className="font-medium break-all text-foreground">{current.name}</span>
        ) : (
          <Button type="button" variant="link" className="h-auto p-0 font-normal underline underline-offset-4" onClick={() => setOpen(true)}>
            Choose an organization
          </Button>
        )}
        {current ? (
          <>
            {" · "}
            <Button type="button" variant="link" className="h-auto p-0 font-normal underline underline-offset-4" onClick={() => setOpen(true)}>
              Switch
            </Button>
          </>
        ) : null}
      </p>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>Choose an organization</DialogTitle>
          </DialogHeader>
          <DialogBody>
            <ul className="space-y-1">
              {accounts.map((account) => (
                <li key={account.id}>
                  <button
                    type="button"
                    aria-current={account.id === value || undefined}
                    className="flex w-full items-center justify-between gap-3 rounded-md px-3 py-2 text-left hover:bg-accent focus-visible:bg-accent focus-visible:outline-none"
                    onClick={() => {
                      onChange(account.id);
                      setOpen(false);
                    }}
                  >
                    <span>
                      <span className="block text-sm font-medium break-all">{account.name}</span>
                      <span className="block text-xs text-muted-foreground">{ROLE_LABELS[account.role]}</span>
                    </span>
                    {account.id === value ? <Check className="size-4 shrink-0" aria-label="Chosen" /> : null}
                  </button>
                </li>
              ))}
            </ul>
          </DialogBody>
        </DialogContent>
      </Dialog>
    </>
  );
}

/**
 * The account an approval connects: the one the person picked, else the only
 * one, else the account this browser's console is working in, when it is
 * one of them. Null when none of these applies: the person then picks.
 */
export function chosenAccount(accounts: Account[], picked: string | null, current: string | undefined): string | null {
  const has = (id: string | null | undefined) => id != null && accounts.some((account) => account.id === id);
  if (has(picked)) return picked;
  if (accounts.length === 1) return accounts[0]!.id;
  return has(current) ? current! : null;
}
