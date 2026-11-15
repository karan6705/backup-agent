import { Component, type ReactNode } from 'react';
import { safeText } from './text';

/** A rendering error shows what broke instead of a blank window. The daemon keeps running either way. */
export class ErrorBoundary extends Component<{ children: ReactNode }, { error?: Error }> {
  override state: { error?: Error } = {};
  static getDerivedStateFromError(error: Error) {
    return { error };
  }
  override render() {
    if (!this.state.error) return this.props.children;
    return (
      <div role="alert" data-testid="render-error" className="p-6 text-sm">
        <h1 className="mb-2 text-lg font-semibold text-destructive">Something in this window broke.</h1>
        <p className="mb-2 text-foreground">Your rooms keep running. Reload the window (Command+R) to try again.</p>
        <pre className="whitespace-pre-wrap text-xs text-muted-foreground">{safeText(this.state.error.message, 1_000)}</pre>
      </div>
    );
  }
}

/**
 * One timeline item, card or plan task: if it fails to render, only it is
 * replaced, with a short note; the rest of the window keeps working.
 */
export class ItemBoundary extends Component<{ children: ReactNode; as?: 'li' | 'div'; className?: string }, { failed: boolean }> {
  override state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  override render() {
    if (!this.state.failed) return this.props.children;
    return <CouldNotDisplay {...(this.props.as ? { as: this.props.as } : {})} {...(this.props.className ? { className: this.props.className } : {})} />;
  }
}

export function CouldNotDisplay({ as = 'div', className }: { as?: 'li' | 'div'; className?: string }) {
  const Tag = as;
  return (
    <Tag data-testid="item-error" className={className ?? 'flex justify-center px-6 py-1'}>
      <span className="rounded-full bg-muted/70 px-2.5 py-0.5 text-[12px] text-muted-foreground">Couldn't display this item.</span>
    </Tag>
  );
}
