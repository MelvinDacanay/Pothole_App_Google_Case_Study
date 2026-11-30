import { FieldValue, type Firestore } from 'firebase-admin/firestore';
import { CONSENT_VERSION, consentAccepted } from '../src/lib/accountConsentPolicy.ts';
import { assertAccountNotDeleting } from './accountDeletionFence.ts';

export { CONSENT_VERSION, consentAccepted };
export const validConsentRequest = consentAccepted;
function consentRef(db: Firestore, uid: string) {
  return db.collection('users').doc(uid).collection('private').doc('consent');
}
export async function hasAccountConsent(db: Firestore, uid: string): Promise<boolean> {
  return consentAccepted((await consentRef(db, uid).get()).data());
}
export async function saveAccountConsent(db: Firestore, uid: string): Promise<void> {
  const ref = consentRef(db, uid);
  await db.runTransaction(async tx => {
    await assertAccountNotDeleting(tx, db, uid);
    const snap = await tx.get(ref);
    if (!consentAccepted(snap.data())) tx.set(ref, {
      ageConfirmed: true, termsAccepted: true, version: CONSENT_VERSION,
      acceptedAt: FieldValue.serverTimestamp(),
    });
  });
}
