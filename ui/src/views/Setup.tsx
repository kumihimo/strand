import { BranchChoice, type Branches } from '../components/BranchChoice.tsx';
import { InstallOffer, InstallProgress } from '../components/InstallTool.tsx';
import { Loading, Notice } from '../components/Notice.tsx';
import { Badge } from '../components/ui/badge.tsx';
import { Button } from '../components/ui/button.tsx';
import { Card, CardContent } from '../components/ui/card.tsx';
import { goToView } from '../useRoute.ts';
import { optionalNote, setupRows, SKIP_KEY } from '../lib/setup.ts';
import type { Tools } from '../useTools.ts';

function skip(): void {
  try {
    sessionStorage.setItem(SKIP_KEY, '1');
  } catch {
    // Storage blocked: the Board still opens, and Setup may show again on the next load.
  }
  goToView('board');
}

/** The tool check and installer: the Tools section at the top of Settings. */
export function SetupView({ tools, branches }: { tools: Tools; branches?: Branches }) {
  const { setup, install, running, checking, refresh } = tools;
  const rows = setup ? setupRows(setup) : [];
  // While GitButler is picked and missing, the choice offers it and shows how its install goes.
  const shown = install?.tool === 'but' && branches?.step.but ? undefined : install;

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
          {tools.firstRun && branches && (
            <Card className="mb-3 gap-0 py-3">
              <CardContent className="px-4">
                <BranchChoice branches={branches} at="setup" />
              </CardContent>
            </Card>
          )}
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
                    {row.install && <InstallOffer offer={row.offer!} tools={tools} />}
                  </CardContent>
                </Card>
              </li>
            ))}
          </ul>
          {shown && <InstallProgress install={shown} offer={setup.offers.find((o) => o.tool === shown.tool)} />}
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
