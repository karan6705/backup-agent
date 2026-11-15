/**
 * Untrusted text (anything an agent, a vendor or a remote user wrote) for the
 * screen. React already escapes it (it is only ever a text node: never HTML,
 * never a link). This also makes invisible tricks visible: control
 * characters, bidi overrides that reorder text, and zero-width characters
 * become a visible marker, so a card cannot show one command and mean
 * another. Long text is cut, with the rest counted.
 */

// eslint-disable-next-line no-control-regex -- finding control characters is the point
const UNSAFE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g;

export const MARKER = '\u2423'; // shown in place of a hidden character

/** A missing value (a field an older or newer daemon did not send) reads as empty text, never a crash. */
const asText = (text: unknown): string => (typeof text === 'string' ? text : text === undefined || text === null ? '' : String(text));

export function safeText(text: string | undefined, max = 4_000): string {
  const clean = asText(text).replace(/\r\n?/g, '\n').replace(UNSAFE, MARKER);
  return clean.length > max ? `${clean.slice(0, max)}\u2026 (${clean.length - max} more characters)` : clean;
}

/** One line: newlines shown as a return symbol, for titles and lists. */
export function safeLine(text: string | undefined, max = 300): string {
  return safeText(asText(text).replace(/\n/g, ' \u23ce '), max);
}
