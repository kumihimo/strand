/** What is asked before something is lost or ended. `yes` and `no` are the words on the buttons. */
export type Question = { title: string; text: string; yes: string; no?: string; destructive?: boolean };

/** A form with typed text is left by Cancel, the X or Esc. */
export const DISCARD: Question = { title: 'Discard your changes?', text: 'What you typed is not saved.', yes: 'Discard', no: 'Keep editing', destructive: true };
