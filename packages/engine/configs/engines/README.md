# Engine presets

Each `*.json` here names an ACP agent so a session can start it by id
(`engine: "acp", acpAgent: "<id>"`). The `id` is lower-case kebab-case,
3 to 40 characters, and the filename must match it.

| Preset     | Runs                                 | Auth                     |
| ---------- | ------------------------------------ | ------------------------ |
| `grok`     | `grok --no-auto-update agent stdio`  | `xai.api_key` method     |
| `opencode` | `opencode acp`                       | the agent's own provider |

Rules for every preset:

- `command` is a command name, never an absolute path. `commandEnv` names the
  variable that overrides it.
- `authMethod` is set explicitly. A cached vendor login is never selected here;
  subscription modes sit behind a feature flag (docs/ARCHITECTURE.md rule 1).
- The agent must send a permission request for anything risky, so the policy
  engine sees it. `opencode` is configured to ask through
  `OPENCODE_CONFIG_CONTENT`.
- `provenance.verifiedAgainst` says which CLI version the preset was last run
  against, or `unverified` when it was written from docs only.

Forked from claw-orchestrator's community preset format (MIT).
