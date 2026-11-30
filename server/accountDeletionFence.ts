import { createHash } from 'node:crypto';
import type { Firestore, Transaction } from 'firebase-admin/firestore';

// No raw UID, email, name or profile is stored in the deletion fence. A hash is
// still a pseudonymous security identifier, not a guarantee of anonymity.
export const deletionKey = (uid: string) => createHash('sha256').update(uid, 'utf8').digest('hex');
export const accountDeletionRef = (db: Firestore, uid: string) => db.collection('accountDeletionLocks').doc(deletionKey(uid));

export async function assertAccountNotDeleting(tx: Transaction, db: Firestore, uid: string): Promise<void> {
  if ((await tx.get(accountDeletionRef(db, uid))).exists) throw new Error('Account deletion is pending or complete.');
}
