import { safeLine, safeText } from '../text';

/**
 * Text an agent (or a vendor, or a remote user) wrote. Shown as plain text in
 * a marked block, with hidden characters made visible. Never HTML, never a link.
 */
export function Untrusted({ text, from, line = false, max }: { text: string; from?: string; line?: boolean; max?: number }) {
  return (
    <span
      data-untrusted={from ?? 'agent'}
      title={from ? `Written by ${safeLine(from, 64)}` : 'Agent text'}
      className="whitespace-pre-wrap break-words rounded border border-dashed border-neutral-700 bg-neutral-900/60 px-1 font-mono text-[0.85em] text-neutral-200"
    >
      {line ? safeLine(text, max) : safeText(text, max)}
    </span>
  );
}
