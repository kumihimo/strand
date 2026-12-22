import { MessageSquareIcon } from 'lucide-react';
import { Hint } from './IconButton.tsx';
import { Dot } from './SessionLight.tsx';
import { Button } from './ui/button.tsx';

/** Opens the manager chat of an epic or a milestone. A live chat has a light and says so in its name. */
export function ChatButton({ id, live, onOpen }: { id: string; live: boolean; onOpen: () => void }) {
  return (
    <Hint text={live ? 'The chat is live' : 'Open the manager chat'}>
      <Button type="button" variant="outline" size="xs" className="cardchat" aria-label={`Chat for ${id}${live ? ' (live)' : ''}`} data-live={live} onClick={onOpen}>
        <MessageSquareIcon aria-hidden="true" />
        Chat
        {live && <Dot state="terminal" />}
      </Button>
    </Hint>
  );
}
