import { useCallback, useEffect, useState } from 'react';
import { cn } from 'cn';
import type { OfferedTool } from '../../../src/core/offered.ts';
import { getInstall, getSetup, startInstall, type InstallState, type SetupView as Setup } from '../api.ts';
import { Loading, Notice } from '../components/Notice.tsx';
import { Badge } from '../components/ui/badge.tsx';
import { Button } from '../components/ui/button.tsx';
import { Card, CardContent } from '../components/ui/card.tsx';
import { Checkbox } from '../components/ui/checkbox.tsx';
import { Label } from '../components/ui/label.tsx';
import { ScrollArea } from '../components/ui/scroll-area.tsx';
import { goToView } from '../useRoute.ts';
import { SCROLL_LIST } from '../lib/look.ts';
import { optionalNote, rowOf, SKIP_KEY, type SetupRow } from '../lib/setup.ts';

const POLL_MS = 1000;

function skip(): void {
  try {
    sessionStorage.setItem(SKIP_KEY, '1');
  } catch {
    // Storage blocked: the Board still opens, and Setup may show again on the next load.
  }
  goToView('board');
}

/** One offered tool that is missing: its licence, source and what runs, a consent box and Install. */
function Offer({ row, busy, onInstall }: { row: SetupRow; busy: boolean; onInstall: (tool: OfferedTool) => void }) {
  const [agreed, setAgreed] = useState(false);
  const o = row.offer!;
  const id = `consent-${o.tool}`;
  return (
    <Card size="sm" className="mt-2 gap-0 px-3 ring-border" data-testid={`offer-${o.tool}`}>
      <dl className="grid grid-cols-[max-content_1fr] gap-x-3 gap-y-1 text-sm">
        <dt className="text-muted-foreground">Licence</dt>
        <dd>
          <a href={o.licence.url} target="_blank" rel="noreferrer" className="underline underline-offset-2">{o.licence.name}</a>
        </dd>
        <dt className="text-muted-foreground">From</dt>
        <dd>{o.source}</dd>
        <dt className="text-muted-foreground">What runs</dt>
        <dd>{o.action}</dd>
      </dl>
      <div className="mt-2.5 flex items-start gap-2">
        <Checkbox id={id} className="mt-0.5" checked={agreed} onCheckedChange={(v) => setAgreed(v === true)} />
        <Label htmlFor={id} className="leading-snug font-normal">
          I accept the {o.title} licence and agree that Strand runs this installer.
        </Label>
      </div>
      <Button type="button" className="mt-2.5 self-start" disabled={!agreed || busy} onClick={() => onInstall(o.tool)}>
        Install {o.title}
      </Button>
    </Card>
  );
}

/** The tool check and installer: the Tools section at the top of Settings. */
export function SetupView({ onError }: { onError: (e: unknown) => void }) {
  const [setup, setSetup] = useState<Setup>();
  const [install, setInstall] = useState<InstallState>();
  const [checking, setChecking] = useState(false);

  const refresh = useCallback(() => {
    setChecking(true);
    getSetup()
      .then((s) => {
        setSetup(s);
        if (s.install) setInstall(s.install);
      }, onError)
      .finally(() => setChecking(false));
  }, [onError]);
  useEffect(refresh, [refresh]);

  // While an install runs, follow its log; when it ends, probe again.
  const running = install?.state === 'running';
  useEffect(() => {
    if (!running || !install) return;
    const tool = install.tool;
    const id = setInterval(() => {
      getInstall(tool).then((st) => {
        setInstall(st);
        if (st.state !== 'running') refresh();
      }, onError);
    }, POLL_MS);
    return () => clearInterval(id);
  }, [running, install, refresh, onError]);

  const onInstall = (tool: OfferedTool) => {
    startInstall(tool).then((r) => setInstall(r.install), onError);
  };

  const rows = setup ? setup.tools.map((t) => rowOf(t, setup)) : [];
  const doneOffer = install && setup?.offers.find((o) => o.tool === install.tool);

  return (
    <section aria-label="Tools" aria-busy={!setup} className="mb-6">
      <h3 className="mb-1 text-base font-semibold">Tools</h3>
      <p className="mb-3.5 text-muted-foreground">
        Strand works with these tools. It can install a missing one from its official source, once you accept its licence. It never signs in for you.
      </p>
      {!setup && <Loading>Checking your tools…</Loading>}
      {setup && (
        <>
          {setup.ready ? (
            <Notice className="mt-0 mb-3">Every tool Strand needs is installed.</Notice>
          ) : null}
          <ul className="flex flex-col gap-3" aria-label="Tools">
            {rows.map((row) => (
              <li key={row.tool.name}>
                <Card className="gap-0 py-3">
                  <CardContent className="px-4">
                    <div className="flex flex-wrap items-center gap-2">
                      <h3 className="text-sm font-semibold">{row.offer?.title ?? row.tool.name}</h3>
                      <Badge variant={row.tool.status === 'ok' ? 'secondary' : 'destructive'}>{row.label}</Badge>
                      {optionalNote(row.tool) && <span className="text-xs text-muted-foreground">{optionalNote(row.tool)}</span>}
                    </div>
                    {row.tool.path && <p className="mt-1 font-mono text-xs text-muted-foreground">{row.tool.path}</p>}
                    {row.note && <p className="mt-1 text-sm">{row.note}</p>}
                    {row.install && <Offer row={row} busy={running} onInstall={onInstall} />}
                  </CardContent>
                </Card>
              </li>
            ))}
          </ul>
          {install && (
            <Card className="mt-3 gap-0 py-3" aria-live="polite">
              <CardContent className="px-4">
                <h3 className="text-sm font-semibold">
                  {install.state === 'running' ? `Installing ${doneOffer?.title ?? install.tool}…` : install.state === 'done' ? `${doneOffer?.title ?? install.tool} is installed` : `${doneOffer?.title ?? install.tool} did not install`}
                </h3>
                {install.state === 'failed' && <Notice kind="error">{install.error}</Notice>}
                {install.state === 'done' && doneOffer && <p className="mt-1 text-sm">{doneOffer.after}</p>}
                {install.log.length > 0 && (
                  <ScrollArea type="auto" className={cn(SCROLL_LIST, 'mt-2 max-h-60 rounded bg-muted')}>
                    <pre className="p-2 pr-2.5 font-mono text-xs whitespace-pre-wrap [overflow-wrap:anywhere]" data-testid="install-log">{install.log.join('\n')}</pre>
                  </ScrollArea>
                )}
              </CardContent>
            </Card>
          )}
          <div className="mt-3 flex items-center gap-3">
            {setup.ready && <Button type="button" onClick={skip}>Go to the Board</Button>}
            <Button type="button" variant="outline" disabled={checking || running} onClick={refresh}>{checking ? 'Checking…' : 'Check again'}</Button>
            {!setup.ready && <Button type="button" variant="outline" onClick={skip}>Skip for now</Button>}
          </div>
        </>
      )}
    </section>
  );
}
