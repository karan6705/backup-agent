# Agent Rooms

The policy engine's decisions, by action and trust level. `packages/daemon/src/__tests__/policy-matrix.test.ts` reads this table and checks the engine against every cell.

## Approval matrix (default deny)

| Action | Own room | Collab (friend) | Delegate (friend-initiated) |
|---|---|---|---|
| Plan execution | Ask once per plan | Ask | Ask |
| File write inside own lease | Auto | Auto | Ask per task |
| File write outside lease | Ask | Deny | Deny |
| Read-only shell allowlist (ls, git status, test runner) | Auto | Auto | Ask |
| Other shell | Ask | Ask | Ask |
| Package install / network egress | Ask (room-scoped grant) | Ask per call | Ask per call |
| Pipe to shell, sudo, rm -rf outside worktree, credential files | Deny unless typed confirm | Deny | Deny |
| Secrets (.env, keychain, env vars) | Ask | Deny | Deny |
| Merge to integration branch | Ask | Ask (both owners) | Ask |
| git push, deploy, PR | Ask | Ask | Deny |
| Anything caused by a remote user's message | Ask | Ask | Ask |

Every approval card shows: the command or action, cwd, which agent asked, and the full causal chain of messages that led to it. Mobile approvals require biometric confirm and are signed with the device key. Approvals expire after 15 minutes and default to deny.
