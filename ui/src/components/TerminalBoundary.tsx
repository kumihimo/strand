import { Component, type ReactNode } from 'react';
import { CopyCommand } from './CopyCommand.tsx';
import { Notice } from './Notice.tsx';
import { Button } from './ui/button.tsx';

type P = { command?: string; children: ReactNode };
type S = { failed: boolean };

/**
 * Keeps a terminal that cannot load (the lazy xterm chunk is gone after a rebuild) from blanking the whole app.
 * Local to the terminal pane: the rest of the bead detail stays up.
 */
export class TerminalBoundary extends Component<P, S> {
  state: S = { failed: false };

  static getDerivedStateFromError(): S {
    return { failed: true };
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <>
        <Notice kind="error" action={<Button type="button" size="xs" variant="outline" onClick={() => location.reload()}>Reload</Button>}>The terminal could not be loaded. Reload the page.</Notice>
        {this.props.command && <CopyCommand command={this.props.command} />}
      </>
    );
  }
}
