import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { cn } from 'cn';
import {
  REVIEW_TIERS, SEVERITIES, SEVERITY_NAMES, SPECIALIST_NAMES, TIERS, endedLine, isOlder, leftOutLines, olderLine, placeOf, progressLine, progressPercent, resultLine, shortSha, takenLine, tierLines, tierName,
  type Finding, type ReviewResult, type ReviewRun, type ReviewTier, type ReviewView, type Severity,
} from '../../../src/core/review.ts';
import { chooseReviewTier, getReview, sendReview, startReview, stopReview } from '../api.ts';
import { useOnChanged } from '../changes.ts';
import { keepFocus } from '../keepFocus.ts';
import { localMinute } from '../lib/date.ts';
import { messageOf } from '../lib/errors.ts';
import { useApi } from '../useApi.ts';
import { usePoll } from '../usePoll.ts';
import { Loading, Nothing, Notice } from './Notice.tsx';
import { Pill } from './Pill.tsx';
import { Button } from './ui/button.tsx';
import { Field, FieldContent, FieldDescription, FieldLabel, FieldLegend, FieldSet, FieldTitle } from './ui/field.tsx';
import { Item, ItemContent, ItemDescription, ItemGroup, ItemTitle } from './ui/item.tsx';
import { Progress } from './ui/progress.tsx';
import { RadioGroup, RadioGroupItem } from './ui/radio-group.tsx';

/** While agents work, and while nothing changes but by a push. */
const FAST_MS = 2_000;
const SLOW_MS = 15_000;

const LOOK: Record<Severity, 'destructive-solid' | 'warning' | 'muted'> = { critical: 'destructive-solid', major: 'warning', minor: 'muted' };
const STEP: Record<ReviewRun['specialists'][number]['state'], { label: string; look: 'muted' | 'info' | 'success' }> = {
  waiting: { label: 'waiting', look: 'muted' },
  running: { label: 'at work', look: 'info' },
  done: { label: 'done', look: 'success' },
  skipped: { label: 'skipped', look: 'muted' },
};

/** What a press led to. It stands where the button is: the one that sends is with the result. */
type Said = { kind: 'error' | 'done'; text: string; send?: boolean };

/** The review of a bead's pull request by agents (ADR 0058). Every text of a finding comes from an agent: it is shown as plain text only. */
export function ReviewTab({ id, onFile, onChanged }: { id: string; onFile: (path: string) => void; onChanged: () => void }) {
  const [failed, setFailed] = useState<string>();
  const { data, reload } = useApi(() => getReview(id).then((v) => (setFailed(undefined), v)), `review:${id}`, (e) => setFailed(messageOf(e)));
  const [picked, setPicked] = useState<ReviewTier>();
  const [busy, setBusy] = useState<'start' | 'stop' | 'send'>();
  const [said, setSaid] = useState<Said>();
  const root = useRef<HTMLDivElement>(null);
  const running = data?.run?.state === 'running';
  usePoll(reload, running ? FAST_MS : SLOW_MS);
  useOnChanged(useCallback(() => void reload(), [reload]));

  // Stop had the focus and went with the end of the review: the tab takes it, so the keys go on from here.
  const was = useRef(running);
  useEffect(() => {
    if (was.current && !running && (document.activeElement ?? document.body) === document.body) root.current?.focus({ preventScroll: true });
    was.current = running;
  }, [running]);

  const act = (what: NonNullable<typeof busy>, pressed: HTMLElement, run: () => Promise<unknown>, done?: string) => {
    // The button goes with what it starts or stops: the next one there takes the focus.
    keepFocus(pressed, () => root.current?.querySelector<HTMLElement>('[data-review-action]:not(:disabled)'));
    setBusy(what);
    setSaid(undefined);
    run()
      .then(() => done && setSaid({ kind: 'done', text: done, send: what === 'send' }), (e) => setSaid({ kind: 'error', text: messageOf(e), send: what === 'send' }))
      .then(() => {
        if (what !== 'send') onChanged();
        // Until that is read the button is still the old one: a second press would start it twice, and take the focus back.
        return reload();
      })
      .finally(() => setBusy(undefined));
  };
  const choose = (tier: ReviewTier) => {
    setPicked(tier);
    setSaid(undefined);
    chooseReviewTier(id, tier)
      .then(reload, (e) => (setPicked(undefined), setSaid({ kind: 'error', text: messageOf(e) })));
  };

  if (!data) return failed ? <Notice kind="error" action={<Button type="button" variant="outline" size="xs" onClick={reload}>Retry</Button>}>{failed}</Notice> : <Loading>Loading the review…</Loading>;
  const { run, result } = data;
  const tier = picked ?? data.tier;
  const answer = said && <Notice kind={said.kind} className="my-0">{said.text}</Notice>;
  const found = !running && result && (
    <Result
      result={result}
      older={isOlder(data)}
      last={run !== undefined}
      onFile={onFile}
      send={
        <>
          <Button type="button" variant="outline" className="self-start" disabled={busy !== undefined} onClick={(e) => act('send', e.currentTarget, () => sendReview(id, result.run), 'Sent to the session.')}>
            {busy === 'send' ? 'Sending…' : 'Send to the session'}
          </Button>
          {said?.send && answer}
        </>
      }
    />
  );
  return (
    <div ref={root} tabIndex={-1} className="@container flex flex-col gap-3 py-1 outline-none" data-testid="review">
      {/* Always there, so a screen reader hears each step and the end of it in its own time. */}
      <p role="status" className="sr-only">{running ? progressLine(run!) : run ? endedLine(run) : result ? resultLine(result) : ''}</p>
      {running ? (
        <Running run={run!}>
          <Button type="button" variant="outline" className="self-start" data-review-action disabled={busy !== undefined} onClick={(e) => act('stop', e.currentTarget, () => stopReview(id))}>
            {busy === 'stop' ? 'Stopping…' : 'Stop review'}
          </Button>
        </Running>
      ) : (
        <>
          {!run && found}
          {run && <Notice kind={run.state === 'failed' ? 'error' : 'warning'} className="my-0">{endedLine(run)}</Notice>}
          <TierChoice view={data} tier={tier} onPick={choose} />
          {tier !== 'none' && (
            <Button type="button" className="self-start" data-review-action disabled={busy !== undefined || data.blocked !== undefined} onClick={(e) => act('start', e.currentTarget, () => startReview(id, tier))}>
              {busy === 'start' ? 'Starting…' : run || result ? 'Start again' : 'Start review'}
            </Button>
          )}
          {tier !== 'none' && data.blocked && <Notice className="my-0">{data.blocked}</Notice>}
        </>
      )}
      {!said?.send && answer}
      {run && found}
      {!running && !result && !run && <Nothing>No review yet.</Nothing>}
    </div>
  );
}

/** None or a tier. What the chosen one runs and costs stands right above Start. */
function TierChoice({ view, tier, onPick }: { view: ReviewView; tier: ReviewTier; onPick: (t: ReviewTier) => void }) {
  const id = useId();
  return (
    <FieldSet className="gap-2">
      <FieldLegend variant="label" id={`${id}-name`} className="mb-2">Review tier</FieldLegend>
      <RadioGroup value={tier} onValueChange={(v) => onPick(v as ReviewTier)} aria-labelledby={`${id}-name`} aria-describedby={`${id}-what`} className="@min-[420px]:grid-cols-3" data-tier={view.tier}>
        {REVIEW_TIERS.map((t) => (
          <FieldLabel key={t} htmlFor={`${id}-${t}`} className="forced-colors:has-data-checked:border-3! forced-colors:has-data-checked:border-[Highlight]!">
            <Field orientation="horizontal">
              <FieldContent>
                <FieldTitle>{tierName(t)}</FieldTitle>
                <FieldDescription>{t === 'none' ? 'Default' : `${TIERS[t].specialists.length} specialists`}</FieldDescription>
              </FieldContent>
              <RadioGroupItem value={t} id={`${id}-${t}`} />
            </Field>
          </FieldLabel>
        ))}
      </RadioGroup>
      <div id={`${id}-what`} role="status" className="space-y-1">
        {tierLines(tier).map((l) => <FieldDescription key={l}>{l}</FieldDescription>)}
      </div>
    </FieldSet>
  );
}

function Running({ run, children }: { run: ReviewRun; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-3">
      <h3 className="text-sm font-medium">{tierName(run.tier)} review of commit <span className="font-mono">{shortSha(run.head)}</span></h3>
      <Progress value={progressPercent(run)} aria-label="Progress of the review" />
      <p className="text-xs text-muted-foreground" aria-hidden="true">{progressLine(run)}</p>
      {children}
      <p className="text-xs text-muted-foreground">It stops when you close Strand.</p>
      <ItemGroup className="gap-1" aria-label="Specialists">
        {run.specialists.map((s) => (
          <Item key={s.key} role="listitem" size="xs" className="px-0 py-0.5">
            <ItemContent><ItemTitle className="text-xs font-normal">{SPECIALIST_NAMES[s.key]}</ItemTitle></ItemContent>
            <Pill variant={STEP[s.state].look}>{STEP[s.state].label}</Pill>
          </Item>
        ))}
      </ItemGroup>
    </div>
  );
}

function Result({ result: r, older, last, onFile, send }: { result: ReviewResult; older: boolean; last: boolean; onFile: (path: string) => void; send: ReactNode }) {
  const left = leftOutLines(r);
  return (
    <section className={cn('flex flex-col gap-3', last ? 'border-t pt-3' : 'border-b pb-3')} aria-label="Result of the review">
      <div>
        <h3 className="text-sm font-medium">{last ? 'Last finished review: ' : ''}{resultLine(r)}</h3>
        <p className="text-xs text-muted-foreground">
          Commit <span className="font-mono">{shortSha(r.head)}</span> of {r.branch}, {localMinute(r.finishedAt)}. {takenLine(r)}
        </p>
      </div>
      {older && <Notice kind="warning" className="my-0">{olderLine(r)}</Notice>}
      {SEVERITIES.map((s) => {
        const of = r.findings.filter((f) => f.severity === s);
        if (of.length === 0) return null;
        return (
          <section key={s} aria-label={SEVERITY_NAMES[s]} className="space-y-1.5">
            <h4 className="flex items-center gap-1.5"><Pill variant={LOOK[s]}>{SEVERITY_NAMES[s]}</Pill><span className="text-xs text-muted-foreground">{of.length}</span></h4>
            <ItemGroup className="gap-1.5">{of.map((f, i) => <FindingItem key={i} f={f} onFile={onFile} />)}</ItemGroup>
          </section>
        );
      })}
      {left.length > 0 && <ul className="space-y-0.5 text-xs text-muted-foreground [overflow-wrap:anywhere]">{left.map((l) => <li key={l}>{l}</li>)}</ul>}
      {r.findings.length > 0 && send}
    </section>
  );
}

function FindingItem({ f, onFile }: { f: Finding; onFile: (path: string) => void }) {
  return (
    <Item role="listitem" variant="outline" size="sm" className="items-start" data-finding={f.severity}>
      <ItemContent className="min-w-0 [overflow-wrap:anywhere]">
        <ItemTitle className="line-clamp-none">{f.title}</ItemTitle>
        <Button type="button" variant="link" size="xs" className="h-auto min-h-6 max-w-full justify-start px-0 text-left font-mono whitespace-normal" onClick={() => onFile(f.file)}>
          <bdi className="[overflow-wrap:anywhere]">{placeOf(f)}</bdi>
        </Button>
        <ItemDescription className="line-clamp-none">{f.problem}</ItemDescription>
        <p className="text-xs text-muted-foreground">Found by: {f.by.map((b) => SPECIALIST_NAMES[b].toLowerCase()).join(', ')}</p>
      </ItemContent>
    </Item>
  );
}
