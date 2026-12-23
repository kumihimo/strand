import { useRef, useState } from 'react';
import { Notice } from './Notice.tsx';
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from './ui/input-group.tsx';

/** The copyable command (`strand work <id>`, or `strand manage` for `what`): what the pane shows when terminals are unavailable or cannot load. */
export function CopyCommand({ command, what = 'a Claude Code session on this bead', reason }: { command: string; what?: string; reason?: string }) {
  const ref = useRef<HTMLInputElement>(null);
  const [copied, setCopied] = useState<string>();
  const copy = () => {
    const select = () => {
      ref.current?.focus();
      ref.current?.select();
      setCopied('Selected. Press Ctrl+C or ⌘C to copy.');
    };
    if (navigator.clipboard?.writeText) navigator.clipboard.writeText(command).then(() => setCopied('Copied'), select);
    else select();
  };
  return (
    <>
      <p className="mb-2 text-muted-foreground">Run in a terminal to start {what}:</p>
      <InputGroup className="mb-2 bg-background">
        <InputGroupInput ref={ref} className="font-mono" readOnly value={command} aria-label="Start session command" onFocus={(e) => e.currentTarget.select()} />
        <InputGroupAddon align="inline-end">
          <InputGroupButton variant="secondary" onClick={copy}>Copy</InputGroupButton>
        </InputGroupAddon>
      </InputGroup>
      {copied && <p className="mb-2 text-muted-foreground" role="status">{copied}</p>}
      {reason && <Notice>Terminal unavailable: {reason}</Notice>}
    </>
  );
}
