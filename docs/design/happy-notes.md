# Notes from studying Happy

Source: github.com/slopus/happy at `e589a1a` (MIT). This is a study only. ARCHITECTURE.md says we reimplement and do not fork, because Happy is a direct competitor.

## What Happy does

**Keys**
- **Master secret:** 32 random bytes, created on the phone at signup.
- **Account identity:** an Ed25519 keypair from `crypto_sign_seed_keypair(master)`. The server knows the account by the public key's hex.
- **Content keypair:** an X25519 box keypair derived from the master with a BIP32-style HMAC-SHA512 tree (`deriveKey(master, 'Happy EnCoder', ['content'])`).
- **Per-session data key:** 32 random bytes from the CLI, sealed to the content public key with an ephemeral `box`.

**Ciphers**
- Legacy mode: secretbox with the master key.
- Data-key mode: AES-256-GCM, with layout `[0x00 | nonce12 | ct | tag16]`.
- Nonces are random. No AAD is used anywhere.

**CLI pairing**
1. The CLI creates an ephemeral box keypair and shows `happy://terminal?<pubkey>` as a QR code.
2. The phone seals a response to that key: either the master secret (V1) or `[0x00 | contentPublicKey]` (V2).
3. The CLI polls the server and opens the response.

**Adding a new phone**
- Same QR flow in reverse. An existing device seals the master secret to the new device's key.

**Permission push**
- The CLI writes the pending request into encrypted `agentState`.
- The phone answers with an encrypted RPC, `<sid>:permission`.

## Weaknesses we must not copy

| Happy weakness | Our rule |
|---|---|
| `/v1/auth` takes a challenge the client picks. A captured login can mint tokens forever. | The server issues a single-use nonce with a short expiry, and the signature covers it. |
| Tokens never expire. "Invalidate" only clears a cache. | Short-lived access tokens, refresh tokens tied to a device, and a revocation list that is checked on every request. |
| Pairing trusts the server. The CLI can't tell whether the phone or the server answered, and the server can downgrade to V1. | `crypto_kx` pairing with a short authentication string (SAS) or fingerprint shown on both screens. No downgrade path. |
| AEAD is used without AAD, so the server can replay, reorder or move ciphertext between sessions. | XChaCha20-Poly1305 with AAD = `room_id \|\| seq \|\| sender_device_id \|\| type`. Receivers reject gaps and replays by `seq`. |
| Plaintext metadata: RPC method names, push titles and bodies, tool names. | Push payloads carry no content. Method names stay inside the ciphertext. |
| `~/.happy/access.key` is written without mode 0600. | Secrets live only in the OS keychain (rule 3). |
| The daemon's `bash` RPC runs with `workingDirectory = null`, which means full machine access. | No remote shell RPC. Every action goes through the policy engine and the worktree lease. |
| Uses the Claude Agent SDK `canUseTool` for permissions. | Not allowed with subscription auth. We spawn the `claude` CLI and use a PreToolUse hook. |

## Impact on Phase 0

- The event envelope keeps `room_id` and `seq` as first-class fields, so they can serve as AAD later.
- `approval` events reserve `device_id` and `signature` for signed mobile approvals in Phase 1.
- No crypto code ships in Phase 0. `packages/crypto` starts in Phase 1.
