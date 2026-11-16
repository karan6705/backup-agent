/**
 * Setup for the daemon's unit tests: vi.waitFor waits up to 5 seconds unless
 * a test says otherwise (vitest's default is 1). Many tests drive real git and
 * stand-in agents, and the suite runs files in parallel, so a busy machine
 * must slow them down, not fail them. Only the limit changes, never what a
 * test checks.
 */
import { vi } from 'vitest';

const original = vi.waitFor.bind(vi);
(vi as { waitFor: typeof vi.waitFor }).waitFor = ((callback: Parameters<typeof vi.waitFor>[0], options?: Parameters<typeof vi.waitFor>[1]) =>
  original(callback, typeof options === 'number' ? options : { timeout: 5_000, ...options })) as typeof vi.waitFor;
