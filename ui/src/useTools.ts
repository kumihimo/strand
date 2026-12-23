import { useCallback, useEffect, useRef, useState } from 'react';
import type { OfferedTool } from '../../src/core/offered.ts';
import { getInstall, getSetup, startInstall, type InstallState, type SetupView } from './api.ts';

const POLL_MS = 1000;

export type Tools = {
  setup?: SetupView;
  /** Something Strand needs is missing, or was when the page opened: the choices of a first run stay in view until it is left. */
  firstRun: boolean;
  /** The last install, which may still run. */
  install?: InstallState;
  running: boolean;
  checking: boolean;
  refresh: () => void;
  onInstall: (tool: OfferedTool, choose?: boolean) => void;
};

/** The tools of first-run setup and the install that runs. One read for the whole Settings page. */
export function useTools(onError: (e: unknown) => void): Tools {
  const [setup, setSetup] = useState<SetupView>();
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

  const firstRun = useRef(false);
  if (setup && !setup.ready) firstRun.current = true;

  const onInstall = (tool: OfferedTool, choose?: boolean) => {
    startInstall(tool, choose).then((r) => setInstall(r.install), onError);
  };
  return { setup, firstRun: firstRun.current, install, running, checking, refresh, onInstall };
}
