import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { VERIFIED_VERSIONS, gateVendorVersion } from '../vendor-version.js';
import { shortTempDir } from './helpers.js';

/** A stand-in CLI (not named like the vendor, so the spawn guard lets it run) that prints a version and a help text. */
function standIn(version: string, help: string) {
  const bin = path.join(shortTempDir(), 'fake-cli');
  fs.writeFileSync(bin, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "${version}"; else cat <<'H'\n${help}\nH\nfi\n`, { mode: 0o755 });
  return bin;
}

describe('the launch-time version gate', () => {
  it('starts a verified version without further checks', async () => {
    const v = VERIFIED_VERSIONS.gemini[0]!;
    await expect(gateVendorVersion('gemini', '/nonexistent', { release: true, version: v })).resolves.toEqual({ version: v, verified: true, notes: [] });
  });

  it('refuses an unverified version in a release build', async () => {
    await expect(gateVendorVersion('claude', standIn('9.9.9 (Claude Code)', ''), { release: true })).rejects.toThrow('claude 9.9.9 is not a version Agent Rooms has verified');
  });

  it('in development, runs the flag check: warns when the flags are there, refuses when a complete help lost one', async () => {
    const ok = await gateVendorVersion('gemini', standIn('0.99.0', '  --acp  x\n  --allowed-mcp-server-names  y\n  -m, --model  z'), { release: false });
    expect(ok).toMatchObject({ version: '0.99.0', verified: false });
    expect(ok.notes[0]).toContain('gemini 0.99.0 is not verified');
    await expect(gateVendorVersion('gemini', standIn('0.99.0', '  --acp  x\n  -m, --model  z'), { release: false })).rejects.toThrow('no longer lists --allowed-mcp-server-names');
  });

  it('only warns about a flag claude does not show, since claude hides options from --help', async () => {
    const r = await gateVendorVersion('claude', standIn('9.9.9 (Claude Code)', '  --output-format  x'), { release: false });
    expect(r.notes.join(' ')).toContain('does not list');
  });

  it('refuses a binary that prints no version', async () => {
    await expect(gateVendorVersion('agy', standIn('no version here', ''), { release: false })).rejects.toThrow('printed no version');
  });
});
