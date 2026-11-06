/**
 * Placeholder for wiring mergeFlags() into the merge step, tracked in
 * docs/TODO.md. Un-skip and write it against the real merge step.
 */
import { describe, it, expect } from 'vitest';

describe('merge step', () => {
  it.skip('the merge step shows every merge flag on the approval card', () => {
    // Merge a branch that changes .gitattributes, .github/workflows/ci.yml and
    // package.json scripts; the merge approval card must list all three, and
    // the merge must not proceed without the owner's approval.
    expect.fail('not wired yet: see docs/TODO.md');
  });
});
