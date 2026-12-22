import { getReview } from '../api.ts';
import { ExtraPills, PriorityPill } from '../components/Pill.tsx';
import { BeadLink } from '../components/BeadLink.tsx';
import { PrButton } from '../components/PrButton.tsx';
import { Card } from '../components/ui/card.tsx';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../components/ui/table.tsx';
import { useOnChanged } from '../changes.ts';
import { reviewRows } from '../lib/views.ts';
import { useCurrentRoute } from '../useRoute.ts';
import { useApi } from '../useApi.ts';
import { usePoll } from '../usePoll.ts';

const POLL_MS = 15_000;

export function ReviewView({ onError }: { onError: (e: unknown) => void }) {
  const route = useCurrentRoute();
  const { data, reload } = useApi(getReview, 'review', onError);
  usePoll(reload, POLL_MS);
  useOnChanged(reload);
  const rows = data ? reviewRows(data) : [];

  return (
    <section aria-label="Review queue" aria-busy={!data}>
      <h2 className="mb-1 text-lg font-semibold">Review queue</h2>
      <p className="mb-3.5 text-muted-foreground">
        Beads with an open PR, most urgent first. Review and merge on the forge; the bead closes when the merge lands.
      </p>
      {!data && <p className="text-xs text-muted-foreground">Loading…</p>}
      {data && rows.length === 0 && <p className="text-xs text-muted-foreground">Nothing waiting for review.</p>}
      {rows.length > 0 && (
        <Card className="gap-0 py-0">
        <Table className="text-xs [&_td]:px-3 [&_th]:px-3">
          <caption className="sr-only">Beads in review, most urgent first</caption>
          <TableHeader>
            <TableRow>
              <TableHead scope="col">Bead</TableHead>
              <TableHead scope="col">Change</TableHead>
              <TableHead scope="col">Pull request</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((c) => (
              <TableRow key={c.id} data-state={route.beadId === c.id ? 'selected' : undefined}>
                <TableCell className="whitespace-nowrap">
                  <BeadLink id={c.id} row /> <PriorityPill priority={c.priority} />
                </TableCell>
                <TableCell className="whitespace-normal">
                  <b>{c.title}</b>
                  <br />
                  <span className="text-muted-foreground text-xs">
                    {c.type}
                    {c.repo ? ` · ${c.repo}` : ''}
                    {c.branch ? ` · ${c.branch}` : ''}
                  </span>
                </TableCell>
                <TableCell className="whitespace-nowrap">
                  {c.pr ? <PrButton pr={c.pr} onError={onError} /> : <span className="text-xs text-muted-foreground">no PR</span>} <ExtraPills card={c} />
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
        </Card>
      )}
    </section>
  );
}
