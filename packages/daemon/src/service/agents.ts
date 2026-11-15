/**
 * Which vendor CLIs are on this Mac, at which version, and whether that
 * version is one we verified. Onboarding (M4) adds sign-in state; this is
 * the part that needs no vendor call beyond `--version`.
 */

import { cliVersion, findOnPath, VERIFIED_VERSIONS, type VendorName } from '@agent-rooms/adapters';
import { AGENT_VENDORS, type AgentStatus } from '@agent-rooms/protocol';
import { disabledReason } from '../features.js';

/** Hidden unless the owner turns on experimental agents (Phase 1 scope). */
export const EXPERIMENTAL_VENDORS: ReadonlySet<string> = new Set(['grok', 'opencode', 'gemini']);

export async function agentStatus(env: NodeJS.ProcessEnv = process.env): Promise<AgentStatus[]> {
  return Promise.all(
    AGENT_VENDORS.map(async (vendor): Promise<AgentStatus> => {
      const experimental = EXPERIMENTAL_VENDORS.has(vendor);
      const disabled = disabledReason(vendor);
      const status = await one(vendor, experimental);
      return disabled ? { ...status, disabled } : status;
    }),
  );

  async function one(vendor: AgentStatus['vendor'], experimental: boolean): Promise<AgentStatus> {
      const bin = findOnPath(vendor, env.PATH);
      if (!bin) return { vendor, installed: false, verified: false, experimental };
      const version = await cliVersion(bin).catch(() => undefined);
      if (!version) return { vendor, installed: true, verified: false, experimental, problem: `${vendor} --version printed no version` };
      return { vendor, installed: true, version, verified: VERIFIED_VERSIONS[vendor as VendorName].includes(version), experimental };
  }
}
