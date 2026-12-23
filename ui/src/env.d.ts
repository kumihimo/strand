declare module '*.css';
declare module '*.png' {
  const url: string;
  export default url;
}

/** What the desktop app's preload gives the page (electron/preload.cjs); absent in a browser tab. */
interface Window {
  /** The locale of the reader's region (ADR 0048); absent when the app could not tell. */
  strandLocale?: string;
  /** The menu hook (ADR 0030). */
  strandMenu?: { onCommand(cb: (command: string) => void): () => void; run(name: string): void };
}
