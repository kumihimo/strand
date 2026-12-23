/**
 * Terminal escape sequences, taken out before output is matched: CSI, then the strings (OSC, DCS, SOS, PM, APC), which end
 * with BEL or ESC \, then the short ones. A string that has not ended takes only its first two characters with it, so what
 * comes after is never hidden.
 */
export const ANSI = /\x1b\[[0-9:;?<>=]*[ -\/]*[@-~]|\x1b[\]PX^_][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[ -\/]*[0-~]/g;
