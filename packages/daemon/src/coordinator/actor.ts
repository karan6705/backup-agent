/** The coordinator acts for the owner's daemon: deterministic code, never an agent (rule 5). */
export const COORDINATOR = { origin: 'owner', actor: { kind: 'coordinator', id: 'coordinator' } } as const;
