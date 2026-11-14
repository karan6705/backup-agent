import { cn } from '../lib/utils';
import { safeLine, safeText } from '../text';
import { RichText } from './RichText';

/**
 * Text an agent (or a vendor, or a remote user) wrote. Always text nodes,
 * with hidden characters made visible; never HTML, never a link. `code`
 * shows it as a command; `rich` allows the small formatting set of RichText.
 */
export function Untrusted({
  text,
  from,
  line = false,
  max,
  variant = 'plain',
  className,
}: {
  text: string;
  from?: string;
  line?: boolean;
  max?: number;
  variant?: 'plain' | 'code' | 'rich';
  className?: string;
}) {
  return (
    <span
      data-untrusted={from ?? 'agent'}
      title={from ? `Written by ${safeLine(from, 64)}` : 'Written by an agent'}
      className={cn(
        'whitespace-pre-wrap [overflow-wrap:anywhere]',
        variant === 'code' && 'block rounded-md bg-muted px-2.5 py-1.5 font-mono text-[12px] leading-relaxed text-foreground',
        className,
      )}
    >
      {variant === 'rich' ? <RichText text={text} {...(max ? { max } : {})} /> : line ? safeLine(text, max) : safeText(text, max)}
    </span>
  );
}
