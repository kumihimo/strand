// What is told on the desktop, and in which words (ADR 0059). Pure. A notification can show on a locked screen, so it has
// our own fixed words, the bead's id and its title, and nothing else that anybody wrote.
import { parseRoute } from '../../ui/src/lib/route.ts';
import type { SwitchKey } from './config.ts';
import { isContainerType } from './facts.ts';
import { plainText } from './review.ts';
import type { Stage } from './stage.ts';

/** What happened, in the order of what comes first when a bead has more than one. */
const WORDS = {
  ci: 'CI failed',
  session: 'Session failed',
  agents: 'Agent review failed',
  approval: 'Waits for your approval',
  review: 'Ready for review',
} as const;
export type NoticeWhat = keyof typeof WORDS;
const ORDER = Object.keys(WORDS) as NoticeWhat[];

/** The switch in Settings of each. */
export const SWITCH_OF: Record<NoticeWhat, Exclude<SwitchKey, 'tray'>> = { ci: 'notifyFailed', session: 'notifyFailed', agents: 'notifyFailed', approval: 'notifyApproval', review: 'notifyReview' };

/** One thing to tell. The same `id`, `what` and `key` is the same event, told once and never again. */
export type NoticeEvent = { id: string; title: string; what: NoticeWhat; key: string; /** For what a forge can say: whether it did, or nobody could ask one. */ forge?: boolean; /** Of a closed bead: it counts as told. */ closed?: true };

type NoticeCard = { id: string; title: string; type: string; status: string; stage: Stage; held: boolean; awaitingApproval: boolean; ciUnknown: boolean; pr?: { number: number } };

export type NoticeFacts = {
  cards: readonly NoticeCard[];
  /** The open pull requests the forges answered about. */
  pulls: readonly { id: string; pull: { headSha: string }; checks?: { state: string }; old?: true }[];
  /** The beads a forge was asked about. */
  asked: { has(id: string): boolean };
  sessions: readonly { sessionId: string; beadId: string; failedAt: string }[];
  reviews: readonly { id: string; run: { run: string; state: string } }[];
  /** The spec the engineer sent back last, as `specOf` gives it, and which request that was. */
  refused: ReadonlyMap<string, { spec: string; request: string }>;
  /** The spec as it stands, as a short hash. */
  specOf: (id: string) => string;
};

const answers = (f: NoticeFacts) => new Map(f.pulls.flatMap((p) => (p.old ? [] : [[p.id, p] as const])));

/**
 * What only a forge can say, of each bead with a pull request: whether it `answered` now. Without an answer nobody knows
 * whether the CI failed long ago, or whether the bead is ready since then.
 */
export function forgeWord(f: NoticeFacts): { id: string; what: 'ci' | 'review'; answered: boolean }[] {
  const pulls = answers(f);
  return f.cards.flatMap((c) => {
    if (c.status === 'closed' || isContainerType(c.type) || !c.pr) return [];
    // While the forge does not say how CI is, it may still fail.
    const answered = pulls.has(c.id) && !c.ciUnknown;
    return [{ id: c.id, what: 'ci' as const, answered }, ...(answered || c.stage === 'review' ? [{ id: c.id, what: 'review' as const, answered }] : [])];
  });
}

/** Everything there is to tell now, told before or not. */
export function eventsOf(f: NoticeFacts): NoticeEvent[] {
  const out: NoticeEvent[] = [];
  const pulls = answers(f);
  for (const c of f.cards) {
    if (isContainerType(c.type)) continue;
    const closed = c.status === 'closed';
    const add = (what: NoticeWhat, key: string, forge?: boolean) => void out.push({ id: c.id, title: c.title, what, key, ...(forge === undefined ? {} : { forge }), ...(closed ? { closed } : {}) });
    const pull = pulls.get(c.id);
    if (!closed && pull?.checks?.state === 'failure') add('ci', pull.pull.headSha, true);
    for (const s of f.sessions) if (s.beadId === c.id) add('session', `${s.sessionId} ${s.failedAt}`);
    for (const r of f.reviews) if (r.id === c.id && r.run.state === 'failed') add('agents', r.run.run);
    if (closed || c.held) continue;
    if (c.awaitingApproval) {
      // One that was sent back waits again once it has changed. Any other edit is still the same spec that waits.
      const back = f.refused.get(c.id);
      if (back?.spec !== f.specOf(c.id)) add('approval', back === undefined ? 'first' : `after ${back.request}`);
    }
    if (c.stage === 'review' && c.pr) {
      if (!f.asked.has(c.id)) add('review', `#${c.pr.number}`, false);
      else if (pull && !c.ciUnknown) add('review', pull.pull.headSha, true);
    }
  }
  return out;
}

export type Notice = { title: string; body: string; /** The bead it is about; none when there are several. */ id?: string };

const TITLE_MAX = 80;
const LINES = 4;

/** One notification for all of `events`, at least one, for the notifications of `platform`. */
export function noticeOf(events: readonly NoticeEvent[], platform: NodeJS.Platform): Notice {
  const first = new Map<string, NoticeEvent>();
  for (const e of [...events].sort((a, b) => ORDER.indexOf(a.what) - ORDER.indexOf(b.what))) if (!first.has(e.id)) first.set(e.id, e);
  const beads = [...first.values()];
  const name = (e: NoticeEvent) => {
    const line = `${e.id} ${plainText(e.title, TITLE_MAX)}`.trim();
    // A Linux desktop may read tags and entities in the body, and one that does not would show an escaped one as it is.
    return platform === 'linux' ? line.replaceAll('<', '‹').replaceAll('>', '›').replaceAll('&', '＆') : line;
  };
  if (beads.length === 1) return { title: WORDS[beads[0]!.what], body: name(beads[0]!), id: beads[0]!.id };
  const lines = beads.slice(0, LINES).map((e) => `${WORDS[e.what]}: ${name(e)}`);
  if (beads.length > LINES) lines.push(`and ${beads.length - LINES} more`);
  return { title: `${beads.length} beads need you`, body: lines.join('\n') };
}

/** The bead the user looks at: in the drawer of a focused window, unless it is `hidden`: folded to its name, or behind a dialog. */
export function beadInView(w: { focused: boolean; url: string; hidden: boolean }): string | undefined {
  if (!w.focused || w.hidden) return undefined;
  const at = w.url.indexOf('#');
  return at < 0 ? undefined : parseRoute(w.url.slice(at)).beadId;
}
