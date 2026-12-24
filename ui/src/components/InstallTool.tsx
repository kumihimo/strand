import { useId, useState } from 'react';
import { cn } from 'cn';
import type { OfferView } from '../../../src/cockpit/setup-routes.ts';
import type { InstallState } from '../api.ts';
import { SCROLL_LIST } from '../lib/look.ts';
import type { Tools } from '../useTools.ts';
import { Notice } from './Notice.tsx';
import { Button } from './ui/button.tsx';
import { Card, CardContent } from './ui/card.tsx';
import { Checkbox } from './ui/checkbox.tsx';
import { Label } from './ui/label.tsx';
import { ScrollArea } from './ui/scroll-area.tsx';

/** One offered tool that is missing: its licence, source and what runs, a consent box and Install. `choose`: it is picked under Branches. */
export function InstallOffer({ offer: o, tools, choose }: { offer: OfferView; tools: Tools; choose?: boolean }) {
  const [agreed, setAgreed] = useState(false);
  const id = useId();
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
      <Button type="button" className="mt-2.5 self-start" disabled={!agreed || tools.running} onClick={() => tools.onInstall(o.tool, choose)}>
        Install {o.title}
      </Button>
    </Card>
  );
}

/** How an install goes, with its log. */
export function InstallProgress({ install, offer }: { install: InstallState; offer?: OfferView }) {
  const title = offer?.title ?? install.tool;
  return (
    <Card className="mt-3 gap-0 py-3" aria-live="polite">
      <CardContent className="px-4">
        <h4 className="text-sm font-semibold">
          {install.state === 'running' ? `Installing ${title}…` : install.state === 'done' ? `${title} is installed` : `${title} did not install`}
        </h4>
        {install.state === 'failed' && <Notice kind="error">{install.error}</Notice>}
        {install.state === 'done' && offer && <p className="mt-1 text-sm">{offer.after}</p>}
        {install.log.length > 0 && (
          <ScrollArea type="auto" className={cn(SCROLL_LIST, 'mt-2 max-h-60 rounded bg-muted')}>
            <pre className="p-2 pr-2.5 font-mono text-xs whitespace-pre-wrap [overflow-wrap:anywhere]" data-testid="install-log">{install.log.join('\n')}</pre>
          </ScrollArea>
        )}
      </CardContent>
    </Card>
  );
}
