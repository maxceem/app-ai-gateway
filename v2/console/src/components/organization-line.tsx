import { shouldShowAccountSwitcher } from "@/lib/permissions";

/**
 * The organization a handoff acts in, when the request already decides it,
 * under the card: nothing to switch. Shown only to a person in several
 * organizations (`shouldShowAccountSwitcher`): with one, organizations are
 * never mentioned. Where the person picks the organization, `AccountLine`
 * shows it instead.
 */
export function OrganizationLine({ name, organizations }: { name: string; organizations: number }) {
  if (!shouldShowAccountSwitcher(organizations)) return null;
  return (
    <p className="text-sm text-muted-foreground">
      Organization <span className="font-medium break-all text-foreground">{name}</span>
    </p>
  );
}
