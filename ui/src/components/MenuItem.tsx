import type { Verdict } from '../../../src/core/bead-rules.ts';
import { DropdownMenuItem } from './ui/dropdown-menu.tsx';

/** One item of an Actions menu, disabled with its reason under it when the rule refuses. */
export function MenuItem({ label, verdict, destructive, onSelect }: { label: string; verdict: Verdict; destructive?: boolean; onSelect: () => void }) {
  return (
    <DropdownMenuItem variant={destructive ? 'destructive' : 'default'} disabled={!verdict.ok} onSelect={onSelect} className="flex-col items-start gap-0">
      <span>{label}</span>
      {!verdict.ok && <span className="text-xs text-muted-foreground">{verdict.reason}</span>}
    </DropdownMenuItem>
  );
}
