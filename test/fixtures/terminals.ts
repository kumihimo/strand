import type { CockpitTerminals } from '../../src/host/client.ts';
import type { Terminals } from '../../src/host/terminals.ts';

/**
 * The cockpit's async terminals over the in-process manager, as the session host serves them: `start`
 * answers without the session id, and every call resolves on a later tick. The route rules stay tested
 * fast, with a fake pty and no host process.
 */
export function inProcess(t: Terminals): CockpitTerminals {
  return {
    list: async () => t.list(),
    get: async (id) => t.get(id),
    liveFor: async (beadId) => t.liveFor(beadId),
    start: async (o) => {
      const { sessionId: _, ...info } = t.start(o);
      return info;
    },
    kill: async (id) => t.kill(id),
    typeLine: async (beadId, text) => t.typeLine(beadId, text),
    typeIdle: async (o) => t.typeIdle(o),
    write: async (id, data) => t.write(id, data),
    resize: async (id, cols, rows) => t.resize(id, cols, rows),
    attach: async (id, onData, onExit) => t.attach(id, onData, onExit),
    host: async () => ({ running: true, version: 'test', readOnly: false }),
    endHost: async () => true,
    killHost: async () => false,
    close: () => {},
  };
}
