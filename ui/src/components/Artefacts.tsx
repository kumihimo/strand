import { useState } from 'react';
import type { ArtefactFile, ArtefactList } from '../../../src/cockpit/model.ts';
import { artefactUrl, openTarget } from '../api.ts';
import { cn } from 'cn';
import { defaultPreview, formatSize, openResultText, previewKind } from '../lib/detail.ts';
import { Hint } from './IconButton.tsx';
import { Nothing, Notice } from './Notice.tsx';
import { Button } from './ui/button.tsx';
import { Card } from './ui/card.tsx';
import { Item, ItemActions, ItemContent, ItemGroup } from './ui/item.tsx';

type P = { beadId: string; artefacts: ArtefactList; onError: (e: unknown) => void };

function Thumb({ beadId, f }: { beadId: string; f: ArtefactFile }) {
  return (
    <div className="thumb border-b bg-muted">
      <span className="absolute top-1.5 left-1.5 rounded bg-background/80 px-1.5 font-mono text-xs text-muted-foreground">{f.kind}</span>
      {previewKind(f) === 'image' ? (
        <img src={artefactUrl(beadId, f.relPath)} alt="" loading="lazy" />
      ) : (
        <span className="font-mono text-muted-foreground">{f.name.includes('.') ? f.name.slice(f.name.lastIndexOf('.')) : f.kind}</span>
      )}
    </div>
  );
}

export function Artefacts({ beadId, artefacts, onError }: P) {
  const [picked, setPicked] = useState<string>();
  const [result, setResult] = useState<string>();
  const all = [...artefacts.kept, ...artefacts.scratch];
  const cur = all.find((f) => f.relPath === picked && previewKind(f)) ?? defaultPreview(artefacts);

  const open = (f: ArtefactFile) => {
    setResult(undefined);
    openTarget({ path: f.relPath, beadId }).then(() => setResult(openResultText(f.name)), onError);
  };

  const tile = (f: ArtefactFile) => (
    <Card key={f.relPath} size="sm" className={cn('gap-0 py-0', cur?.relPath === f.relPath && 'ring-2 ring-primary')}>
      <Hint text={`Preview ${f.name}`}>
      <Button type="button" variant="ghost" className="h-auto w-full flex-col items-stretch gap-0 rounded-none p-0 text-left font-normal whitespace-normal disabled:opacity-100" disabled={!previewKind(f)} onClick={() => setPicked(f.relPath)}>
        <Thumb beadId={beadId} f={f} />
        <div className="truncate px-2 pt-1.5 pb-0.5 font-mono text-xs" title={f.name}>{f.name}</div>
        <div className="px-2 pb-1.5 text-xs text-muted-foreground">{formatSize(f.size)}</div>
      </Button>
      </Hint>
      <div className="flex justify-end gap-1 px-2 pb-2">
        <Button type="button" variant="outline" size="xs" onClick={() => open(f)}>Open</Button>
      </div>
    </Card>
  );

  const empty = all.length === 0 && artefacts.transcripts.length === 0;
  const kind = cur && previewKind(cur);
  return (
    <>
      <div className="mb-2.5 flex flex-wrap items-center gap-2">
        <span className="min-w-0 flex-1 truncate font-mono text-xs text-muted-foreground">artefacts/{beadId}/</span>
      </div>
      {result && <Notice>{result}</Notice>}
      {empty && (
        <Nothing page>
          No artefacts yet. Claude saves mockups, screenshots and recordings here as it works; iterations go to <span className="font-mono">scratch/</span>.
        </Nothing>
      )}
      {cur && kind && (
        <Card size="sm" className="mb-3 gap-0 py-0">
          <div className="flex items-center gap-2 border-b px-2.5 py-1.5 text-xs">
            <b className="font-mono">{cur.relPath}</b>
            <span className="text-muted-foreground">{formatSize(cur.size)}</span>
            <span className="spacer" />
            <Button type="button" variant="outline" size="xs" onClick={() => open(cur)}>Open</Button>
          </div>
          <div className="preview-body bg-muted">
            {kind === 'image' ? (
              <img src={artefactUrl(beadId, cur.relPath)} alt={cur.name} className="[image-rendering:pixelated]" />
            ) : (
              <iframe sandbox="" src={artefactUrl(beadId, cur.relPath)} title={`Preview of ${cur.name}`} />
            )}
          </div>
        </Card>
      )}
      {!empty && (
        <>
          <div className="mb-2">
            <h4 className="mb-1.5 text-xs font-semibold uppercase tracking-wide text-muted-foreground">Kept ({artefacts.kept.length})</h4>
            {artefacts.kept.length ? <div className="tiles">{artefacts.kept.map(tile)}</div> : <Nothing>None.</Nothing>}
          </div>
          <div className="mb-2">
            <h4 className="mb-1.5 text-xs font-semibold uppercase tracking-wide text-muted-foreground">Scratch · iterations ({artefacts.scratch.length})</h4>
            {artefacts.scratch.length ? <div className="tiles">{artefacts.scratch.map(tile)}</div> : <Nothing>Empty.</Nothing>}
          </div>
          <div className="mb-2">
            <h4 className="mb-1.5 text-xs font-semibold uppercase tracking-wide text-muted-foreground">Sessions · archived transcripts ({artefacts.transcripts.length})</h4>
            {artefacts.transcripts.length === 0 && <Nothing>None archived yet.</Nothing>}
            {artefacts.transcripts.length > 0 && (
              <ItemGroup className="gap-1!">
                {artefacts.transcripts.map((f) => (
                  <Item key={f.relPath} role="listitem" size="xs" variant="outline" className="flex-nowrap py-1 text-xs">
                    <ItemContent className="min-w-0"><span className="truncate font-mono">{f.relPath}</span></ItemContent>
                    <ItemActions>
                      <span className="text-muted-foreground">{formatSize(f.size)}</span>
                      <Button type="button" variant="outline" size="xs" onClick={() => open(f)}>Open</Button>
                    </ItemActions>
                  </Item>
                ))}
              </ItemGroup>
            )}
          </div>
        </>
      )}
    </>
  );
}
