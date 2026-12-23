import { useMemo } from 'react';
import { processPatch, registerCustomCSSVariableTheme } from '@pierre/diffs';
import { FileDiff, type FileDiffOptions } from '@pierre/diffs/react';
import type { DiffView } from '../lib/diff.ts';

// Colours come from the --diffs-* variables of .diffcode in index.css, so the diff follows the app's theme by itself.
const THEME = 'strand';
registerCustomCSSVariableTheme(THEME, {});

const options = (diffStyle: DiffView): FileDiffOptions<undefined, undefined> => ({
  theme: THEME,
  diffStyle,
  // DiffTab draws each file's name, status and counts.
  disableFileHeader: true,
  // The patch holds only the changed parts: name the lines (@@) rather than offer to expand what is not there.
  hunkSeparators: 'metadata',
  // + and - signs, so added and removed do not rest on colour alone.
  diffIndicators: 'classic',
  // The library mixes a line's colour from the background and gives no variable for the result: set it as is, so the
  // colours on screen are the ones the contrast test checks. A fixed string, never text from a diff.
  // The rules of index.css for scroll bars end at the shadow root too: the same thumb, from the same variables.
  unsafeCSS:
    '[data-line-type=change-addition]{background-color:var(--diff-added)}[data-line-type=change-deletion]{background-color:var(--diff-removed)}' +
    '[data-code]::-webkit-scrollbar-thumb{min-width:32px;border:2px solid var(--scroll-edge);border-radius:5px;background:var(--scroll-thumb) padding-box}' +
    '[data-code]:is(:hover,:focus-visible){--scroll-used:1}[data-code]:is(:hover,:focus-visible)::-webkit-scrollbar-thumb{background-color:var(--scroll-thumb-use)}' +
    '[data-code]::-webkit-scrollbar-thumb:hover,[data-code]::-webkit-scrollbar-thumb:active{background-color:var(--scroll-thumb-grab)}',
});
const OPTIONS: Record<DiffView, FileDiffOptions<undefined, undefined>> = { unified: options('unified'), split: options('split') };

/**
 * One file's patch, drawn by @pierre/diffs in a shadow root. The library escapes the text (it builds HTML from a
 * syntax tree), loads a language's grammar from the app's own files when it is first needed, and runs no worker.
 * Loaded lazily by DiffTab. A type change holds two patches, a delete and a create.
 */
export function DiffCode({ patch, view }: { patch: string; view: DiffView }) {
  const files = useMemo(() => processPatch(patch, { throwOnError: true }).files, [patch]);
  return (
    <div className="diffcode">
      {files.map((f, i) => (
        <FileDiff key={i} fileDiff={f} options={OPTIONS[view]} />
      ))}
    </div>
  );
}
