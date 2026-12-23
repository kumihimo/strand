// A stand-in for Claude Code in a real terminal, which marks the session index as its hooks do. Text and Enter send a
// prompt, whose words are what the turn does: `plan`, `question` and `permission` show a dialog, `slow` is a tool that runs
// for a while, `words` an answer with the words of a dialog. A key goes to the dialog when there is one, else into the prompt.
import { setTimeout as sleep } from 'node:timers/promises';
import { clearNeedsYou, markDialog, markNeedsYou, markPrompt } from '../../src/core/sessions.ts';

const [dir, id] = [process.env.STAND_IN_DIR!, process.env.STAND_IN_ID!];
const DIALOGS = ['plan', 'question', 'permission'];
const say = (x: string): void => void process.stdout.write(`${x}\r\n`);
let box = '';
/** The open dialog: which line is chosen, what is in its field, and who waits for the answer. */
let open: { at: number; field: string; answer: (a: string) => void } | undefined;

const drawBox = () => say(`────\r\n❯ ${box}\r\n────\r\n  ? for shortcuts`);

async function dialog(name: string): Promise<string> {
  say(`HOOK ${name}`);
  markDialog(dir, id);
  await sleep(400);
  const got = new Promise<string>((answer) => (open = { at: 0, field: '', answer }));
  say(`ASKS ${name}\r\n ❯ 1. Yes\r\n   2. No\r\n   3. Type something\r\n\r\n Esc to cancel`);
  const a = await got;
  open = undefined;
  say(`ANSWER<${a}>`);
  return a;
}

async function turn(text: string): Promise<void> {
  markPrompt(dir, id);
  say(`SENT<${text}>`);
  for (const word of text.split(' ')) {
    await sleep(100);
    if (word === 'words') say('I added the hint "Esc to cancel" to the form.');
    if (word === 'slow') {
      say('RUNS');
      await sleep(1500);
      clearNeedsYou(dir, id);
    }
    if (!DIALOGS.includes(word)) continue;
    const a = await dialog(word);
    if (a === 'esc') return drawBox();
    await sleep(100);
    if (a !== 'no') clearNeedsYou(dir, id);
  }
  say('Done.');
  drawBox();
  markNeedsYou(dir, id);
}

function key(k: string): void {
  if (!open) {
    if (k === '\r') {
      if (box) void turn(box);
      box = '';
    } else if (!k.startsWith('\x1b')) box += k;
  } else if (k === '\r') open.answer(['yes', 'no', open.field][open.at]!);
  else if (k === '\x1b') open.answer('esc');
  else if (k === '\x1b[B') open.at = Math.min(open.at + 1, 2);
  else if (open.at === 2) open.field += k;
  else if (k === '1' || k === '2') open.answer(k === '1' ? 'yes' : 'no');
}

process.stdin.setRawMode(true);
process.stdin.on('data', (d) => {
  for (const k of d.toString('utf8').match(/\x1b\[[A-Z]|[^]/g) ?? []) key(k);
});
say('READY');
