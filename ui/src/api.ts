import type { BeadStart, Board, BeadDetail, Epic, Milestone } from '../../src/cockpit/model.ts';
import type { EpicTree } from '../../src/cockpit/epic-tree.ts';
import type { SettingsView } from '../../src/core/settings.ts';
import type { InstallState, SetupView } from '../../src/cockpit/setup-routes.ts';
import type { OfferedTool } from '../../src/core/offered.ts';
import type { LinkKind } from '../../src/core/bead-rules.ts';
import type { ContainerAction, ContainerKind, ContainerPlan } from '../../src/core/container-rules.ts';
import type { BeadDiff, DiffKind } from '../../src/core/diff.ts';
import type { ReviewTier, ReviewView } from '../../src/core/review.ts';
import { ApiError, errorFromResponse } from './lib/errors.ts';
import type { ChatState } from '../../src/cockpit/chat-routes.ts';
import type { TerminalInfo } from '../../src/host/terminal-api.ts';
import { socketUrl } from './lib/terminal.ts';

export { ApiError };

/** A 409 from an edit whose `version` is old: `current` is the bead as it is now. */
export class StaleBeadError extends ApiError {
  current: BeadDetail;
  constructor(message: string, current: BeadDetail) {
    super(409, message);
    this.name = 'StaleBeadError';
    this.current = current;
  }
}

export function staleFrom(status: number, text: string): StaleBeadError | undefined {
  if (status !== 409) return undefined;
  try {
    const b = JSON.parse(text) as { error?: unknown; current?: BeadDetail } | null;
    if (b?.current && typeof b.current === 'object') {
      return new StaleBeadError(typeof b.error === 'string' ? b.error : 'This bead changed since you opened it.', b.current);
    }
  } catch {
    // Not JSON: fall through to the plain error.
  }
  return undefined;
}

/** A 409 from closing or deleting an epic or a milestone: `plan` is what to ask about before it is done. */
export class AskFirstError extends ApiError {
  plan: ContainerPlan;
  constructor(message: string, plan: ContainerPlan) {
    super(409, message);
    this.name = 'AskFirstError';
    this.plan = plan;
  }
}

export function planFrom(status: number, text: string): AskFirstError | undefined {
  if (status !== 409) return undefined;
  try {
    const b = JSON.parse(text) as { error?: unknown; plan?: ContainerPlan } | null;
    return b?.plan && typeof b.plan === 'object' ? new AskFirstError(String(b.error), b.plan) : undefined;
  } catch {
    return undefined;
  }
}

async function call<T>(path: string, init?: { method?: 'POST' | 'PUT' | 'DELETE'; body?: unknown; /** A limit in time. */ ms?: number }): Promise<T> {
  let res: Response;
  let text: string;
  const hasBody = init?.body !== undefined;
  try {
    res = await fetch(path, {
      credentials: 'same-origin',
      method: init?.method ?? 'GET',
      headers: hasBody ? { 'content-type': 'application/json' } : undefined,
      body: hasBody ? JSON.stringify(init.body) : undefined,
      signal: init?.ms ? AbortSignal.timeout(init.ms) : undefined,
    });
    text = await res.text();
  } catch (e) {
    if (e instanceof Error && e.name === 'TimeoutError') throw new ApiError(0, 'Strand did not answer in time. Try again.');
    throw errorFromResponse(0, e instanceof Error ? e.message : String(e));
  }
  if (!res.ok) throw staleFrom(res.status, text) ?? planFrom(res.status, text) ?? errorFromResponse(res.status, text);
  return (text ? JSON.parse(text) : undefined) as T;
}

const enc = encodeURIComponent;

export type NewBead = {
  title: string;
  type: string;
  priority?: number;
  repo?: string;
  context?: string[];
  parent?: string;
  description?: string;
  acceptance?: string;
  /** A milestone bead's id. */
  milestone?: string;
  /** A milestone's due date, `YYYY-MM-DD`. */
  due?: string;
  /** An epic's colour. */
  colour?: string;
};
/** The repo folders under the workspace, as the server read them at `at`. */
export type RepoList = { repos: string[]; at: string };
export type CreatedBead = { id: string; title: string; type: string; priority: number; labels: string[] };

export const getBoard = () => call<Board>('/api/board');
export const getBead = (id: string) => call<BeadDetail>(`/api/beads/${enc(id)}`);
/** The git diff of the bead's work: its branch, or its repo folder's uncommitted changes. */
export const getDiff = (id: string, which: DiffKind) => call<BeadDiff>(`/api/beads/${enc(id)}/diff/${which}`);
/** The review of the bead's pull request by agents (ADR 0058). Only `startReview` starts one: call it from the engineer's press. */
export const getReview = (id: string) => call<ReviewView>(`/api/beads/${enc(id)}/review`);
export const chooseReviewTier = (id: string, tier: ReviewTier) => call<ReviewView>(`/api/beads/${enc(id)}/review/tier`, { method: 'PUT', body: { tier } });
export const startReview = (id: string, tier: ReviewTier) => call<ReviewView>(`/api/beads/${enc(id)}/review/start`, { method: 'POST', body: { tier } });
export const stopReview = (id: string) => call<{ stopping: true }>(`/api/beads/${enc(id)}/review/stop`, { method: 'POST', body: {} });
/** `run` is the review on screen: a newer one is not sent unseen. */
export const sendReview = (id: string, run: string) => call<{ sent: true }>(`/api/beads/${enc(id)}/review/send`, { method: 'POST', body: { run } });
export const getEpics = () => call<Epic[]>('/api/epics');
export const getEpicTree = (id: string) => call<EpicTree>(`/api/epics/${enc(id)}/tree`);
export const getMilestones = () => call<Milestone[]>('/api/milestones');
/** What the hover over each bead says. */
export const getStarts = () => call<BeadStart[]>('/api/starts');
/**
 * Puts the beads in the epic or milestone `into`, or in none when it is null. `from` is where the page has each bead
 * now: one that has moved since refuses the call.
 */
export const placeBeads = (kind: ContainerKind, ids: string[], into: string | null, from: Record<string, string | null>) =>
  call<{ changed: number }>(`/api/${kind}s/assign`, { method: 'POST', body: { ids, [kind]: into, from } });
/** Closes or deletes an epic or a milestone. An AskFirstError carries what to ask; `token` is that plan's, once agreed to. */
export const endContainer = (action: ContainerAction, id: string, token?: string) =>
  call<{ warning?: string }>(`/api/containers/${enc(id)}/${action}`, { method: 'POST', body: token === undefined ? {} : { token } });
export const getRepos = () => call<RepoList>('/api/repos');
/** Reads the workspace again. */
export const refreshRepos = () => call<RepoList>('/api/repos/refresh', { method: 'POST', body: {} });
/**
 * 200 { approved, warn? }; a 409 (closed, already approved, spec problems, WIP refused) throws an ApiError with the
 * server's message. With `version`, a bead that moved since is not approved: a StaleBeadError.
 */
export const approveSpec = (id: string, version?: string) =>
  call<{ approved: true; warn?: string }>(`/api/beads/${enc(id)}/approve`, { method: 'POST', body: version === undefined ? {} : { version } });
/** 200 { released, warning? }. `warning` says some session bindings were not cleared. A 409 (not in Specify any more, or a live session) throws an ApiError with the server's message. */
export const releaseBead = (id: string) => call<{ released: true; warning?: string }>(`/api/beads/${enc(id)}/release`, { method: 'POST', body: {} });
export const deleteBead = (id: string) => call<{ deleted: true; warning?: string }>(`/api/beads/${enc(id)}`, { method: 'DELETE' });
export const editLink = (id: string, body: { action: 'add' | 'remove'; kind: LinkKind; target: string }) =>
  call<{ ok: true }>(`/api/beads/${enc(id)}/links`, { method: 'POST', body });
export const addComment = (id: string, text: string) => call<{ ok: true }>(`/api/beads/${enc(id)}/comments`, { method: 'POST', body: { text } });
export const closeBead = (id: string, reason: string) =>
  call<{ closed: true; warning?: string }>(`/api/beads/${enc(id)}/close`, { method: 'POST', body: { reason } });
export const reopenBead = (id: string) => call<{ status: 'open' | 'in_progress' }>(`/api/beads/${enc(id)}/reopen`, { method: 'POST', body: {} });
export const requestChanges = (id: string, note: string) =>
  call<{ ok: true }>(`/api/beads/${enc(id)}/request-changes`, { method: 'POST', body: { note } });
export const createBead = (input: NewBead) => call<CreatedBead>('/api/beads', { method: 'POST', body: input });
export type BeadEditBody = { version: string } & Partial<{
  title: string;
  description: string;
  acceptance: string;
  design: string;
  type: string;
  priority: number;
  parent: string;
  /** An empty string clears the primary repo. With `context`, it replaces the bead's repo labels. */
  repo: string;
  context: string[];
  /** A milestone bead's id; an empty string takes the bead out of its milestone. */
  milestone: string;
  /** A milestone's due date; an empty string takes it away. */
  due: string;
  /** An epic's colour; an empty string is automatic. */
  colour: string;
}>;
/** 200 { changed, rebaselined, warning? }. A stale `version` throws a StaleBeadError carrying the current bead; other refusals throw an ApiError. */
export const editBead = (id: string, body: BeadEditBody) =>
  call<{ changed: string[]; rebaselined: boolean; warning?: string }>(`/api/beads/${enc(id)}`, { method: 'PUT', body });
export const openTarget = (t: { path?: string; url?: string; beadId?: string }) =>
  call<unknown>('/api/open', { method: 'POST', body: t });
export type TerminalList = { available: boolean; reason?: string; terminals: TerminalInfo[] };
export type SessionBody = { mode: 'work' | 'specify' } | { mode: 'resume'; sessionId: string };
export const getTerminals = () => call<TerminalList>('/api/terminals');
/**
 * The session host: none (`preparing` while a start makes the copy it will run from), or its version and whether
 * it is an older app's, whose sessions are read-only, or one that does not answer (`notAnswering`, with its message).
 */
export type HostState =
  | { running: false; preparing?: true }
  | { running: false; preparing?: never; notAnswering: true; message: string }
  | { running: true; version: string; readOnly: boolean; message?: string };
export const getHost = () => call<HostState>('/api/host');
/** Asks the session host to end every session and stop; `ended` is false when no host ran. */
export const endHost = () => call<{ ended: boolean }>('/api/host/end', { method: 'POST', body: {} });
/** Kills a session host that does not answer, with its tree; `killed` is false when none was. */
export const killHost = () => call<{ killed: boolean }>('/api/host/kill', { method: 'POST', body: {} });
/** 201 { terminal }. 404 (no repo folder), 409 (limit, or the bead has a live terminal) and 503 throw an ApiError with the server's message. */
export const startSession = (beadId: string, body: SessionBody) =>
  call<{ terminal: TerminalInfo }>(`/api/beads/${enc(beadId)}/session`, { method: 'POST', body });
/** 200 { stopping: true }: the call returns at once, the process may take a few seconds to end. */
export const stopTerminal = (tid: string) => call<{ stopping: true }>(`/api/terminals/${enc(tid)}`, { method: 'DELETE' });
/** A manager chat (`workspace`, or an epic's or milestone's id): its live terminal and the sessions Resume offers. */
export const getChat = (scope: string) => call<ChatState>(`/api/chats/${enc(scope)}`);
export type ChatBody = { mode: 'start' } | { mode: 'resume'; sessionId: string };
/** 201 { terminal }. 404, 409 (closed, limit, live already, a released session) and 503 throw an ApiError with the server's message. */
export const startChat = (scope: string, body: ChatBody) => call<{ terminal: TerminalInfo }>(`/api/chats/${enc(scope)}/session`, { method: 'POST', body });
/** Takes the chat's sessions off its Resume list and archives them. A 409 means it is live. */
export const releaseChat = (scope: string) => call<{ released: true; warning?: string }>(`/api/chats/${enc(scope)}/release`, { method: 'POST', body: {} });
export const terminalSocketUrl = (tid: string) => socketUrl(location, tid);
/** The work queue (ADR 0023): queued Backlog bead ids, front first. `available` is false without terminals. */
export type QueueState = { available: boolean; reason?: string; ids: string[] };
export const getQueue = () => call<QueueState>('/api/queue');
/** Appends Backlog beads in this order. 404 (unknown), 409 (not in Backlog) and 503 throw an ApiError. */
export const addToQueue = (ids: string[]) => call<{ ids: string[] }>('/api/queue', { method: 'POST', body: { ids } });
/** Reorders the queue; an id left out leaves it. 409 when the list names an id that is not queued. */
export const setQueueOrder = (ids: string[]) => call<{ ids: string[] }>('/api/queue', { method: 'PUT', body: { ids } });
export const removeFromQueue = (id: string) => call<{ ids: string[] }>(`/api/queue/${enc(id)}`, { method: 'DELETE' });
export const artefactUrl = (id: string, rel: string) => `/api/beads/${enc(id)}/artefact?rel=${enc(rel)}`;

export type Settings = SettingsView & { giteaToken: boolean };
/** The page makes one request at a time for its settings, so one that hangs may not hold the others for ever. A save may wait for the beads. */
const SETTINGS_MS = 30_000;
export const getSettings = () => call<Settings>('/api/settings', { ms: SETTINGS_MS });
/** 200 with the saved settings. A 400 throws an ApiError whose `fields` holds a message per refused field; nothing was saved. */
export const saveSettings = (patch: Record<string, unknown>) => call<Settings>('/api/settings', { method: 'PUT', body: patch, ms: SETTINGS_MS });

export type { InstallState, SetupView };
export const getSetup = () => call<SetupView>('/api/setup');
/** Start the official installer of a missing tool; `consent` is the ticked box beside its licence (ADR 0029), `choose` that it was picked under Branches. */
export const startInstall = (tool: OfferedTool, choose = false) => call<{ install: InstallState }>('/api/setup/install', { method: 'POST', body: { tool, consent: true, ...(choose ? { choose } : {}) } });
/** GitButler is picked again while it is being installed: saved when that succeeds. */
export const chooseInstalling = () => call<InstallState>('/api/setup/install/but/choose', { method: 'POST' });
export const getInstall = (tool: OfferedTool) => call<InstallState>(`/api/setup/install/${enc(tool)}`);
