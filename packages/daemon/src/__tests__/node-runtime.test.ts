/**
 * The Node binary for the daemon's helper processes (shim, hook client, npm)
 * and the variables that must never reach agents or installs.
 */
import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { nodeBinary, NodeRuntimeError } from '../node-runtime.js';
import { npmEnv } from '../installs/npm.js';
import { tempDir } from './fixtures.js';

describe('the Node binary for helper processes', () => {
  it('is this process’s Node outside Electron, and AR_NODE_BIN when the app names one', () => {
    expect(nodeBinary({}, { node: '24.0.0' } as unknown as NodeJS.ProcessVersions)).toBe(process.execPath);
    expect(nodeBinary({ AR_NODE_BIN: process.execPath }, process.versions)).toBe(fs.realpathSync(process.execPath));
  });

  it('inside Electron, refuses to fall back to the Electron helper (it is not Node)', () => {
    expect(() => nodeBinary({}, { electron: '45.1.0', node: '24.22.1' } as unknown as NodeJS.ProcessVersions)).toThrow(NodeRuntimeError);
    expect(() => nodeBinary({}, { electron: '45.1.0' } as unknown as NodeJS.ProcessVersions)).toThrow(/AR_NODE_BIN/);
  });

  it('refuses a relative or non-executable AR_NODE_BIN', () => {
    expect(() => nodeBinary({ AR_NODE_BIN: 'node' }, process.versions)).toThrow(/absolute/);
    const file = path.join(tempDir('ar-node-'), 'not-node');
    fs.writeFileSync(file, '', { mode: 0o644 });
    expect(() => nodeBinary({ AR_NODE_BIN: file }, process.versions)).toThrow(/not an executable/);
  });
});

describe('the installer environment', () => {
  it('is built from scratch: no ELECTRON_RUN_AS_NODE, no NODE_OPTIONS, whatever the daemon has', () => {
    const before = { ...process.env };
    process.env.ELECTRON_RUN_AS_NODE = '1';
    process.env.NODE_OPTIONS = '--require /tmp/evil.js';
    try {
      const env = npmEnv({ args: [], cwd: '/w', home: '/h', tempDir: '/t', protectedPaths: [], proxyPort: 1, scripts: false }, '/usr/local/bin/node');
      expect(Object.keys(env).filter((k) => k.startsWith('ELECTRON_') || k.startsWith('NODE_'))).toEqual([]);
    } finally {
      process.env = before;
    }
  });
});
