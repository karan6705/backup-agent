import { describe, it, expect } from 'vitest';
import { VERIFIED_VERSIONS } from '@agent-rooms/adapters';
import { FLAGS, VENDORS, missingFlags, pinnedVersions } from './sweep.js';

describe('the compat sweep', () => {
  it('has a pinned version in the matrix for every vendor it checks', () => {
    const pinned = pinnedVersions();
    for (const v of VENDORS) expect(pinned[v], v).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it('keeps the launch-time verified versions equal to the matrix', () => {
    const pinned = pinnedVersions();
    for (const v of VENDORS) expect(VERIFIED_VERSIONS[v], v).toContain(pinned[v]);
  });

  it('finds flags only as whole option names in help text', () => {
    const help = 'Options:\n  --acp            Starts ACP\n  --model-id <x>\n  -m, --model <M>\n      --allowed-mcp-server-names  Allowed\n  [--cwd]';
    expect(missingFlags(help, ['--acp', '--model', '--allowed-mcp-server-names', '--cwd'])).toEqual([]);
    expect(missingFlags('  --model-id <x>\n  --acp-mode', ['--model', '--acp'])).toEqual(['--model', '--acp']);
  });

  it('checks every flag our launches pass for each vendor', () => {
    expect(FLAGS.grok.flags).toContain('--no-leader');
    expect(FLAGS.gemini.flags).toContain('--allowed-mcp-server-names');
    expect(FLAGS.agy.flags).toEqual(expect.arrayContaining(['--gemini-dir', '--disable-telemetry', '--include-default-customizations']));
    expect(FLAGS.claude.helpIsComplete).toBe(false);
  });
});
