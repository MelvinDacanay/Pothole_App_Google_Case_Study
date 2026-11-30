import { isReadableMedia, retireMedia } from './mediaStore.ts';
import { type Auth } from 'firebase-admin/auth';
import { FieldPath, FieldValue, Timestamp, type Firestore, type Query } from 'firebase-admin/firestore';
import { MINIGAME_IDS } from './games.ts';
import { hasRedaction } from './photoRedaction.ts';
import { PHOTO_PRIVACY_VERSION, SANITIZER_VERSION } from './photoPrivacy.ts';
import { isIndependentRecord } from './locationPolicy.ts';
import { accountDeletionRef, deletionKey } from './accountDeletionFence.ts';

const FORMER = 'deleted_contributor';
const approved = (v: FirebaseFirestore.DocumentData) => ['accepted', 'reported', 'acknowledged', 'repaired'].includes(String(v.status)) && v.verificationStatus === 'accepted';
const approvedSubmission = (v: FirebaseFirestore.DocumentData) => ['distinct', 'evidence_added'].includes(String(v.duplicateStatus));

async function deleteQueryDocs(db: Firestore, query: Query): Promise<number> {
  let count = 0;
  for (;;) {
    const snap = await query.limit(300).get();
    if (snap.empty) return count;
    const batch = db.batch();
    for (const d of snap.docs) batch.delete(d.ref);
    await batch.commit();
    count += snap.size;
  }
}

// The old schema stores a sorted UID pair in relatedId, not a reverse subject
// index. Match the complete pair and collection path; never match on usernames
// (which can change or be reused). Paginate so even removed friendships are
// covered. This legacy scan costs reads proportional to the notice collection.
async function deleteOtherFriendNotices(db: Firestore, uid: string): Promise<number> {
  let count = 0;
  let after: FirebaseFirestore.QueryDocumentSnapshot | undefined;
  for (;;) {
    const base = db.collectionGroup('items').orderBy(FieldPath.documentId()).limit(200);
    const page = await (after ? base.startAfter(after) : base).get();
    if (page.empty) return count;
    const batch = db.batch();
    let matched = 0;
    for (const doc of page.docs) {
      const parts = doc.ref.path.split('/');
      const data = doc.data();
      if (parts.length !== 4 || parts[0] !== 'notifications' || parts[2] !== 'items' || parts[1] === uid) continue;
      if (!['friend_request', 'friend_accepted'].includes(String(data.type))) continue;
      const pair = [uid, parts[1]].sort().join('__');
      // A truncated long legacy key may be ambiguous; do not erase another person's notice.
      if (pair.length <= 128 && data.relatedId === pair) { batch.delete(doc.ref); matched++; }
    }
    if (matched) await batch.commit();
    count += matched;
    after = page.docs[page.docs.length - 1];
  }
}

function removeUnapprovedLocation(): FirebaseFirestore.UpdateData<FirebaseFirestore.DocumentData> {
  const fields = ['lat', 'lng', 'formattedAddress', 'streetName', 'normalizedStreet', 'neighborhood', 'city', 'state', 'postalCode', 'placeId', 'coordinateSource', 'streetSource', 'locationPolicyVersion', 'locationUserCorrected'];
  return Object.fromEntries(fields.map(key => [key, FieldValue.delete()]));
}

export async function deleteUserAccountAndPersonalData(params: {
  serverDb: Firestore;
  adminAuth: Auth;
  uid: string;
}): Promise<{
  deletedPersonalDocs: number;
  anonymizedPotholes: number;
  anonymizedSubmissions: number;
  authDeleted: boolean;
}> {
  const { serverDb: db, adminAuth, uid } = params;
  const fence = accountDeletionRef(db, uid);
  // Fail closed before starting cleanup. The rules and authenticated API both
  // reject new ordinary writes for this account. Deletion itself remains retryable.
  await db.runTransaction(async tx => {
    const snap = await tx.get(fence);
    if (!snap.exists) tx.create(fence, { startedAt: FieldValue.serverTimestamp() });
  });
  let deletedPersonalDocs = 0;

  const profile = db.collection('users').doc(uid);
  const notices = db.collection('notifications').doc(uid);
  const achievements = db.collection('achievements').doc(uid);
  for (const query of [profile.collection('private'), profile.collection('storageChecks'), notices.collection('items'), achievements.collection('badges')]) {
    deletedPersonalDocs += await deleteQueryDocs(db, query);
  }

  // Remove profiles early to prevent profile-backed effects from finding them.
  // The administrator audit history is an intentional, separately disclosed
  // operational retention exception. It is not an enrollment or authority source.
  const directRefs = [profile, notices, achievements, db.collection('admins').doc(uid), db.collection('leaderboardStats').doc(uid), ...MINIGAME_IDS.map(id => db.collection('gameStats').doc(`${uid}_${id}`))];
  const directBatch = db.batch();
  for (const ref of directRefs) directBatch.delete(ref);
  await directBatch.commit();
  deletedPersonalDocs += directRefs.length;

  deletedPersonalDocs += await deleteQueryDocs(db, db.collection('potholeCases').where('userId', '==', uid));
  deletedPersonalDocs += await deleteQueryDocs(db, db.collection('friendships').where('participantUids', 'array-contains', uid));
  deletedPersonalDocs += await deleteOtherFriendNotices(db, uid);
  deletedPersonalDocs += await deleteQueryDocs(db, db.collection('activityFeed').where('actorUid', '==', uid));
  deletedPersonalDocs += await deleteQueryDocs(db, db.collection('gameStats').where('uid', '==', uid));

  let anonymizedPotholes = 0;
  for (;;) {
    const snap = await db.collection('potholes').where('primaryContributorUid', '==', uid).limit(250).get();
    if (snap.empty) break;
    const batch = db.batch();
    for (const doc of snap.docs) {
      const p = doc.data();
      const keep = approved(p);
      batch.update(doc.ref, {
        primaryContributorUid: FORMER, primaryContributorUsername: 'former_contributor', primaryContributorDisplayName: 'Former Patcher',
        primaryContributorPhotoURL: FieldValue.delete(), accuracyMeters: FieldValue.delete(), aiReviewSummary: FieldValue.delete(),
        ...(keep ? (isIndependentRecord(p) ? { formattedAddress: String(p.streetName || '') } : {}) : { ...removeUnapprovedLocation(), status: 'rejected', verificationStatus: 'rejected' }),
        updatedAt: FieldValue.serverTimestamp(),
      });
    }
    await batch.commit(); anonymizedPotholes += snap.size;
  }
  let anonymizedSubmissions = 0;
  for (;;) {
    const snap = await db.collection('submissions').where('userId', '==', uid).limit(250).get();
    if (snap.empty) break;
    const batch = db.batch();
    for (const doc of snap.docs) {
      const s = doc.data();
      const keep = approvedSubmission(s);
      batch.update(doc.ref, {
        userId: FORMER, username: 'former_contributor', displayName: 'Former Patcher',
        notes: FieldValue.delete(), accuracyMeters: FieldValue.delete(), verificationId: FieldValue.delete(), aiSummary: FieldValue.delete(),
        ...(keep ? (isIndependentRecord(s) ? { formattedAddress: String(s.streetName || '') } : {}) : { ...removeUnapprovedLocation(), duplicateStatus: 'rejected' }),
        updatedAt: FieldValue.serverTimestamp(),
      });
    }
    await batch.commit(); anonymizedSubmissions += snap.size;
  }

  // Retain global anti-duplicate claims and global usage ceilings, not the
  // account-specific observations, effects, and quota documents.
  for (const collection of ['imageVerifications', 'imageAnalysisCache', 'verificationBudgets', 'mediaBudgets', 'roadLookups', 'contributionEffects']) {
    deletedPersonalDocs += await deleteQueryDocs(db, db.collection(collection).where('ownerId', '==', uid));
  }
  const hash = deletionKey(uid);
  for (const [collection, prefix] of [['redactionBudgets', `user_${hash}_`], ['geocodingBudgets', `user_${hash}_`], ['geocodingBudgets', `userday_${hash}_`]]) {
    deletedPersonalDocs += await deleteQueryDocs(db, db.collection(collection).orderBy(FieldPath.documentId()).startAt(prefix).endAt(prefix + '\uf8ff'));
  }

  // Keep only approved evidence with the current sanitizer/redaction markers.
  // This verifies processing metadata, NOT the absence of every identifying detail.
  // Old unsafe photos are retired; accepted infrastructure coordinates remain.
  for (;;) {
    const media = await db.collection('mediaObjects').where('ownerId', '==', uid).limit(30).get();
    if (media.empty) break;
    for (const doc of media.docs) {
      await db.runTransaction(async tx => {
        const current = await tx.get(doc.ref), m = current.data();
        if (!m || m.ownerId !== uid) return;
        const [subs, pots] = await Promise.all([
          tx.get(db.collection('submissions').where('mediaId', '==', doc.id)),
          tx.get(db.collection('potholes').where('primaryMediaId', '==', doc.id)),
        ]);
        const targetIds = [...new Set(subs.docs.filter(s => approvedSubmission(s.data()) && s.data().userId === FORMER).map(s => String(s.data().potholeId || '')).filter(Boolean))];
        const targetPots = await Promise.all(targetIds.map(id => tx.get(db.collection('potholes').doc(id))));
        const linked = pots.docs.some(p => approved(p.data()) && p.data().primaryContributorUid === FORMER) || targetPots.some(p => p.exists && approved(p.data()!));
        const retain = linked && doc.id.startsWith('med_') && isReadableMedia(m) && m.state === 'ready' && m.sanitizerVersion === SANITIZER_VERSION && m.privacyVersion === PHOTO_PRIVACY_VERSION && hasRedaction(m);
        if (retain) tx.update(doc.ref, { ownerId: FORMER, uploadRequestHash: FieldValue.delete(), sourceContentHash: FieldValue.delete(), cleanupAfter: FieldValue.delete() });
        else retireMedia(tx, db, doc.ref, m);
      });
    }
  }

  // Auth is last so a failed cleanup can be retried by the same account. Do not
  // return success when deletion fails. Already deleted is idempotent success.
  try { await adminAuth.deleteUser(uid); }
  catch (err) { if ((err as { code?: string }).code !== 'auth/user-not-found') throw new Error('Authentication account deletion failed. Retry account deletion.'); }
  try {
    // Retain a UID-keyed security fence long enough for old ID tokens to expire. Configure
    // Firestore TTL on expiresAt; if TTL/finalization fails, the safer fence stays.
    await fence.set({ completedAt: FieldValue.serverTimestamp(), expiresAt: Timestamp.fromMillis(Date.now() + 24 * 60 * 60 * 1000) }, { merge: true });
  } catch { console.warn('Account deletion fence finalization failed; the security fence remains.'); }
  return { deletedPersonalDocs, anonymizedPotholes, anonymizedSubmissions, authDeleted: true };
}
