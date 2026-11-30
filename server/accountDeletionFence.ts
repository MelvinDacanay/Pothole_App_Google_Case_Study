import { createHash } from 'node:crypto';
import type { Firestore, Transaction } from 'firebase-admin/firestore';

// The server-only fence uses the UID as its document key so Firestore rules
// can look it up directly. No email, name or profile is stored. The UID is
// a pseudonymous security identifier. deletionKey remains for legacy quotas.
export const deletionKey = (uid: string) => createHash('sha256').update(uid, 'utf8').digest('hex');
export const accountDeletionRef = (db: Firestore, uid: string) => db.collection('accountDeletionLocks').doc(uid);

export async function assertAccountNotDeleting(tx: Transaction, db: Firestore, uid: string): Promise<void> {
  if ((await tx.get(accountDeletionRef(db, uid))).exists) throw new Error('Account deletion is pending or complete.');
}
