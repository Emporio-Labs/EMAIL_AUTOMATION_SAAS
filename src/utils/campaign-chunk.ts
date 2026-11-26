/**
 * Pure helpers for the campaign scheduler's duplicate-send protection (flaw B1).
 * No database access here, so they can be unit tested.
 */

import { normalizeEmail } from './normalize-email';

export type ClaimedContact = { id: string; email: string };

/**
 * Splits a claimed chunk into recipients that already have an email job for this
 * campaign (created before a crash, or by another instance) and recipients that
 * still need one. The first group must never be sent again.
 */
export function splitByExistingJobs(
  claimed: ClaimedContact[],
  contactIdsWithJob: Set<string>,
): { alreadySent: ClaimedContact[]; toSend: ClaimedContact[] } {
  const alreadySent: ClaimedContact[] = [];
  const toSend: ClaimedContact[] = [];
  for (const contact of claimed) {
    (contactIdsWithJob.has(contact.id) ? alreadySent : toSend).push(contact);
  }
  return { alreadySent, toSend };
}

/**
 * Maps each normalized email to its campaign_contacts.id, the key the send
 * pipeline stores on the job. If two rows normalize to the same address, the
 * first wins; the other gets no job and is recorded as skipped.
 */
export function contactIdByEmail(contacts: ClaimedContact[]): Map<string, string> {
  const byEmail = new Map<string, string>();
  for (const contact of contacts) {
    const email = normalizeEmail(contact.email);
    if (!byEmail.has(email)) byEmail.set(email, contact.id);
  }
  return byEmail;
}

/** After a send: recipients with a job were sent; the rest were filtered out (suppressed, unsubscribed, duplicate). */
export function splitSendResult(
  attempted: ClaimedContact[],
  contactIdsWithJob: Set<string>,
): { sent: string[]; skipped: string[] } {
  const sent: string[] = [];
  const skipped: string[] = [];
  for (const contact of attempted) {
    (contactIdsWithJob.has(contact.id) ? sent : skipped).push(contact.id);
  }
  return { sent, skipped };
}
