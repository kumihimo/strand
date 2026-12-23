import type { BeadCard } from '../../../src/cockpit/model.ts';
import { openTarget } from '../api.ts';
import { prRef } from '../lib/detail.ts';
import { Hint } from './IconButton.tsx';
import { Button } from './ui/button.tsx';

type P = {
  pr: NonNullable<BeadCard['pr']>;
  /** Words before the ref, such as `Open PR`. */
  label?: string;
  /** Only the number on the button, where there is no room for the repo, which the hint then says. */
  short?: boolean;
  onError: (e: unknown) => void;
};

/** The PR opens through /api/open when the server knows its url; otherwise the ref is plain text. */
export function PrButton({ pr, label, short, onError }: P) {
  const ref = prRef(pr);
  const url = ref.url;
  const text = short ? `PR #${pr.number}` : label ? `${label} ${ref.text}` : ref.text;
  if (!url) return <span className="font-mono wrap-anywhere">{label ? `PR ${ref.text}` : ref.text}</span>;
  return (
    <Hint text={short ? `Open ${ref.text}` : 'Open the pull request'}>
      <Button type="button" variant="outline" size="xs" className="font-mono" aria-label={short ? `${text} of ${pr.owner}/${pr.repo}` : undefined} onClick={() => openTarget({ url }).catch(onError)}>
        {text}
      </Button>
    </Hint>
  );
}
