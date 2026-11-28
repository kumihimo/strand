// The packaged app's hooks call the Node it carries (ADR 0031). The checkout's hooks/hooks.json runs
// `node "${CLAUDE_PLUGIN_ROOT}/..."`, Node from PATH; this rewrite swaps only that `node` for the bundled one,
// reached through ${CLAUDE_PLUGIN_ROOT} so Claude Code's cache copy and an AppImage's new mount path both work.

/** The bundled Node as a hook command starts it, quoted for the shell Claude Code runs hooks in. */
export function bundledNodeCommand(platform: NodeJS.Platform): string {
  return `"\${CLAUDE_PLUGIN_ROOT}/vendor/node/${platform === 'win32' ? 'node.exe' : 'node'}"`;
}

type Hooks = { hooks?: Record<string, { hooks?: { command?: unknown }[] }[]> };

function commandsOf(text: string): string[] {
  const h = JSON.parse(text) as Hooks;
  if (h === null || typeof h !== 'object' || typeof h.hooks !== 'object' || h.hooks === null) throw new Error('hooks.json has no "hooks" object');
  return Object.values(h.hooks).flatMap((groups) =>
    groups.flatMap((g) =>
      (g.hooks ?? []).map((x) => {
        if (typeof x.command !== 'string') throw new Error('a hook in hooks.json has no command');
        return x.command;
      }),
    ),
  );
}

/**
 * hooks.json with each command's leading `node` replaced by the bundled Node, and nothing else changed (the
 * edit is on the text, so the layout stays). A command already on the bundled Node is left alone, so a second
 * run changes nothing. Any other command throws: the build stops rather than ship a hook that needs PATH.
 */
export function rewriteHooks(text: string, platform: NodeJS.Platform): string {
  const node = bundledNodeCommand(platform);
  for (const c of commandsOf(text)) {
    if (!c.startsWith('node "') && !c.startsWith(`${node} `)) throw new Error(`hook command does not start with node: ${c}`);
  }
  const escaped = JSON.stringify(node).slice(1, -1);
  const out = text.replace(/("command"\s*:\s*")node (?=\\")/g, (_m, lead: string) => `${lead}${escaped} `);
  for (const c of commandsOf(out)) {
    if (!c.startsWith(`${node} "`)) throw new Error(`hook command was not rewritten: ${c}`);
  }
  return out;
}
