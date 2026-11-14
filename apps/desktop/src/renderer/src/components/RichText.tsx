import type { ReactNode } from 'react';
import { safeText } from '../text';

/**
 * Agent-written text with the little formatting agents use: ``` blocks,
 * `code` and **bold**. Built only from text nodes and a fixed set of
 * elements (pre, code, strong): no HTML, no links, no images, ever.
 */
export function RichText({ text, max = 32_000 }: { text: string; max?: number }) {
  const clean = safeText(text, max);
  const parts = clean.split(/```[^\n`]*\n?([\s\S]*?)(?:```|$)/g);
  return (
    <>
      {parts.map((part, i) =>
        i % 2 === 1 ? (
          <pre key={i} className="my-1.5 overflow-x-auto rounded-md bg-background/70 px-2.5 py-2 font-mono text-[12px] leading-relaxed">
            {part.replace(/\n$/, '')}
          </pre>
        ) : (
          <span key={i}>{inline(part)}</span>
        ),
      )}
    </>
  );
}

const MENTION = /(^|[^A-Za-z0-9_@.-])(@[a-z0-9][a-z0-9-]{0,62})(?![A-Za-z0-9_-])/gi;

/** Text with each @mention set off (a styled span; still only text). */
export function withMentions(text: string, className = 'font-semibold text-primary'): ReactNode[] {
  const out: ReactNode[] = [];
  let last = 0;
  for (const m of text.matchAll(MENTION)) {
    const start = m.index + m[1]!.length;
    if (start > last) out.push(text.slice(last, start));
    out.push(
      <span key={start} data-mention={m[2]!.slice(1).toLowerCase()} className={className}>
        {m[2]}
      </span>,
    );
    last = start + m[2]!.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

function inline(text: string): ReactNode[] {
  const out: ReactNode[] = [];
  const re = /`([^`\n]+)`|\*\*([^*\n]+)\*\*/g;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(...withMentions(text.slice(last, m.index)));
    out.push(
      m[1] !== undefined ? (
        <code key={m.index} className="rounded-sm bg-background/60 px-1 py-px font-mono text-[0.88em]">
          {m[1]}
        </code>
      ) : (
        <strong key={m.index} className="font-semibold">
          {m[2]}
        </strong>
      ),
    );
    last = re.lastIndex;
  }
  if (last < text.length) out.push(...withMentions(text.slice(last)));
  return out;
}
