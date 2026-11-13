/**
 * Approval cards and notices for a UI: each new card goes out on the API
 * stream, and the owner's answer comes back through `approval.answer`
 * (ApprovalService.answer, which checks the typed code and the expiry). The
 * prompt itself only waits; if nobody answers, the card expires and is
 * recorded as expired (default deny).
 */

import type { ApprovalPrompt, Notifier } from '../policy/approvals.js';
import type { DaemonApi } from './api.js';

export function createUiPrompt(api: DaemonApi): ApprovalPrompt {
  return (card, signal) => {
    api.emitCard(card);
    return new Promise((resolve) => {
      // Answered or expired: the service has already settled it; this answer is ignored.
      signal.addEventListener('abort', () => resolve({ granted: false, approver: { kind: 'desktop', id: 'no-answer' } }), { once: true });
    });
  };
}

export function createUiNotifier(api: DaemonApi): Notifier {
  return (notice) => api.emitNotice(notice);
}
