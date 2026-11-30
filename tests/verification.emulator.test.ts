import {redactionFields} from '../server/photoRedaction.ts';
import {prepareImage} from '../server/imageBytes.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { initializeApp, deleteApp } from 'firebase-admin/app';
import { getFirestore, Timestamp, FieldValue } from 'firebase-admin/firestore';
import { initializeApp as initClientApp, deleteApp as deleteClientApp } from 'firebase/app';
import { getFirestore as getClientFirestore, connectFirestoreEmulator, doc as clientDoc, setDoc as clientSetDoc, getDoc as clientGetDoc } from 'firebase/firestore';
import sharp from 'sharp';
import { verifyImage } from '../server/verification.ts';
import { commitVerifiedSubmission, commitPendingReview, type SubmissionInput } from '../server/submission.ts';
import { storeSanitizedUpload, loadMediaBytes, runMediaMaintenance, mediaBackend } from '../server/mediaStore.ts';
import { SANITIZER_VERSION } from '../server/photoPrivacy.ts';

const host = process.env.FIRESTORE_EMULATOR_HOST || '';
const safe = /^(localhost|127\.0\.0\.1|\[::1\]):\d+$/.test(host);

test('real local Firestore emulator: concurrent manual approvals and exact-image claims', { skip: !safe ? 'Start a loopback-only Firestore emulator first. No production access permitted.' : false }, async () => {
  const app = initializeApp({ projectId: 'demo-patchup-verification' }, `test-${randomUUID()}`);
  const db = getFirestore(app);
  const id = randomUUID().replaceAll('-', ''), uid = `u_${id}`, mediaId = `med_${id}`, submissionId = `sub_${id}`;
  process.env.PATCHUP_IMAGE_AI_ENABLED = 'false';
  process.env.PATCHUP_AUTO_ACCEPT = 'false';
  const fixture = fs.readFileSync(new URL('./fixtures/fixture-1.jpg', import.meta.url));

  try {
    await db.collection('users').doc(uid).set({ username: 'tester', displayName: 'Tester', distinctPotholeCount: 0, evidenceCount: 0, potholesCollectedCount: 0 });
    await db.collection('mediaObjects').doc(mediaId).set({ ownerId: uid, contentType: 'image/jpeg', data: fixture, ...redactionFields(prepareImage(fixture,'image/jpeg').imageHash) });
    const v = await verifyImage(db, { uid, mediaId, bytes: fixture, mime: 'image/jpeg', consent: false });
    const p: SubmissionInput = { uid, mediaId, submissionId, verificationId: v.verificationId, requestedAction: 'provisional_review', actionType: 'provisional_review', targetPotholeId: '', lat: 33.75, lng: -84.39, coordinateSource: 'manual_pin', streetSource:'user_observed', formattedAddress: 'Example St', streetName: 'Example St', normalizedStreet: 'example st', neighborhood: '', city: 'Atlanta', state: 'GA', postalCode: '', placeId: '', jurisdiction: 'atldot', locationUserCorrected: false, notes: '', duplicateConfidence: 0, candidatePotholeIds: [] };
    const a = await commitVerifiedSubmission(db, p);
    assert.equal(a.duplicateStatus, 'pending_review');
    const outcomes = await Promise.all([
      commitPendingReview(db, { uid: 'admin', email: '' }, submissionId, 'confirm_distinct', '', 'review'),
      commitPendingReview(db, { uid: 'admin', email: '' }, submissionId, 'confirm_distinct', '', 'review')
    ]);
    assert.equal(outcomes.filter(x => !x.alreadyResolved).length, 1);
    assert.equal((await db.collection('users').doc(uid).get()).data()?.distinctPotholeCount, 1);
  } finally {
    await db.terminate();
    await deleteApp(app);
  }
});

test('real local Firestore emulator: security rules deny direct client media writes and cross-user reads', { skip: !safe ? 'Start a loopback-only Firestore emulator first.' : false }, async () => {
  const clientApp = initClientApp({ projectId: 'demo-patchup-verification', apiKey: 'fake-key' }, `client-${randomUUID()}`);
  const clientDb = getClientFirestore(clientApp);
  const [h, port] = host.split(':');
  connectFirestoreEmulator(clientDb, h, Number(port));

  try {
    // 1. Direct client write to mediaObjects denied
    await assert.rejects(
      clientSetDoc(clientDoc(clientDb, 'mediaObjects', 'med_direct_client_hack'), {
        mediaId: 'med_direct_client_hack',
        ownerId: 'attacker'
      }),
      (err: { code?: string }) => err.code === 'permission-denied'
    );

    // 2. Direct client write to server collections denied
    await assert.rejects(
      clientSetDoc(clientDoc(clientDb, 'imageVerifications', 'ver_fake'), { fake: true }),
      (err: { code?: string }) => err.code === 'permission-denied'
    );

    // 3. Raw cross-user activity feed read denied
    await assert.rejects(
      clientGetDoc(clientDoc(clientDb, 'activityFeed', 'evt_secret')),
      (err: { code?: string }) => err.code === 'permission-denied'
    );
  } finally {
    await deleteClientApp(clientApp);
  }
});

test('real local Firestore emulator: upload metadata removal, legacy photo fallback, and GCS fail-closed', { skip: !safe ? 'Start a loopback-only Firestore emulator first.' : false }, async () => {
  const app = initializeApp({ projectId: 'demo-patchup-verification' }, `test-${randomUUID()}`);
  const db = getFirestore(app);
  const id = randomUUID().replaceAll('-', '');
  const uid = `u_${id}`, mediaId = `med_${id}`, legacyId = `med_leg_${id}`;

  try {
    // 1. Create photo with embedded EXIF metadata
    const rawPhoto = await sharp({ create: { width: 400, height: 300, channels: 3, background: '#336699' } })
      .withExif({ IFD0: { Artist: 'LEAKED_PRIVATE_IDENTITY', ImageDescription: 'LEAKED_GPS_33_75' } })
      .jpeg()
      .toBuffer();

    // 2. Store via server storeSanitizedUpload (Firestore backend)
    process.env.PATCHUP_MEDIA_STORAGE = 'firestore';
    const uploadRes = await storeSanitizedUpload(db, { uid, mediaId, bytes: rawPhoto, mime: 'image/jpeg' }, async (_db,_uid,clean)=>clean);
    assert.equal(uploadRes.contentType, 'image/jpeg');

    const storedDoc = (await db.collection('mediaObjects').doc(mediaId).get()).data()!;
    assert.equal(storedDoc.ownerId, uid);
    assert.equal(storedDoc.sanitizerVersion, SANITIZER_VERSION);
    assert.ok(storedDoc.thumbnailBytes <= 40000);
    assert.equal(storedDoc.data.includes(Buffer.from('LEAKED_PRIVATE_IDENTITY')), false);

    // 3. Load via loadMediaBytes: canonical
    const loaded = await loadMediaBytes(mediaId, storedDoc, 'evidence');
    assert.equal(loaded.contentType, 'image/jpeg');
    const loadedMeta = await sharp(loaded.buffer).metadata();
    assert.equal(loadedMeta.exif, undefined);

    // 4. Legacy photographs without sanitizerVersion dynamically sanitized on display
    await db.collection('mediaObjects').doc(legacyId).set({
      ownerId: uid,
      contentType: 'image/jpeg',
      data: rawPhoto,
      createdAt: FieldValue.serverTimestamp()
    });
    const legacyDoc = (await db.collection('mediaObjects').doc(legacyId).get()).data()!;
    const legacyLoaded = await loadMediaBytes(legacyId, legacyDoc, 'evidence', 'display');
    assert.equal(legacyLoaded.contentType, 'image/jpeg');
    assert.equal(legacyLoaded.buffer.includes(Buffer.from('LEAKED_PRIVATE_IDENTITY')), false);
    const legacyMeta = await sharp(legacyLoaded.buffer).metadata();
    assert.equal(legacyMeta.exif, undefined);

    // 5. Cloud Storage compatibility: fail closed when bucket unconfigured
    delete process.env.PATCHUP_MEDIA_BUCKET;
    process.env.PATCHUP_MEDIA_STORAGE = 'gcs';
    await assert.rejects(
      storeSanitizedUpload(db, { uid, mediaId: `med_gcs_${id}`, bytes: rawPhoto, mime: 'image/jpeg' }, async (_db,_uid,clean)=>clean),
      /Private media bucket is not configured/
    );
    process.env.PATCHUP_MEDIA_STORAGE = 'firestore';
  } finally {
    await db.terminate();
    await deleteApp(app);
  }
});

test('real local Firestore emulator: migration dry-run and media maintenance', { skip: !safe ? 'Start a loopback-only Firestore emulator first.' : false }, async () => {
  const app = initializeApp({ projectId: 'demo-patchup-verification' }, `test-${randomUUID()}`);
  const db = getFirestore(app);
  const id = randomUUID().replaceAll('-', '');
  const uid = `u_${id}`;
  const now = Date.now();

  const rawBytes = await sharp({ create: { width: 200, height: 200, channels: 3, background: '#444444' } }).jpeg().toBuffer();

  const acceptedMediaId = `med_acc_${id}`;
  const pendingMediaId = `med_pnd_${id}`;
  const expiredAbandonedId = `med_abn_${id}`;

  try {
    await db.collection('users').doc(uid).set({ username: `user_${id}`, displayName: 'Tester' });

    // Accepted pothole with media
    await db.collection('mediaObjects').doc(acceptedMediaId).set({
      ownerId: uid,
      contentType: 'image/jpeg',
      data: rawBytes,
      state: 'ready',
      cleanupAfter: Timestamp.fromMillis(now - 1000)
    });
    await db.collection('potholes').doc(`pot_${id}`).set({
      primaryMediaId: acceptedMediaId,
      primaryContributorUid: uid,
      status: 'accepted',
      verificationStatus: 'accepted'
    });

    // Pending review submission with media
    await db.collection('mediaObjects').doc(pendingMediaId).set({
      ownerId: uid,
      contentType: 'image/jpeg',
      data: rawBytes,
      state: 'ready'
    });
    await db.collection('submissions').doc(`sub_${id}`).set({
      mediaId: pendingMediaId,
      userId: uid,
      duplicateStatus: 'pending_review'
    });

    // Abandoned upload that expired
    await db.collection('mediaObjects').doc(expiredAbandonedId).set({
      ownerId: uid,
      contentType: 'image/jpeg',
      data: rawBytes,
      state: 'ready',
      cleanupAfter: Timestamp.fromMillis(now - 1000)
    });

    // Run media maintenance
    const maint = await runMediaMaintenance(db, now);
    assert.ok(maint.retired >= 1, 'Abandoned upload should be retired');
    assert.ok(maint.retained >= 1, 'Accepted pothole media should be retained');

    const abandonedAfter = await db.collection('mediaObjects').doc(expiredAbandonedId).get();
    assert.equal(abandonedAfter.exists, false, 'Expired abandoned media should be removed from mediaObjects');
    const retiredDoc = await db.collection('mediaRetired').doc(expiredAbandonedId).get();
    assert.equal(retiredDoc.exists, true, 'Retired tombstone should be recorded');

    const acceptedAfter = (await db.collection('mediaObjects').doc(acceptedMediaId).get()).data()!;
    assert.equal(acceptedAfter.cleanupAfter, undefined, 'Accepted media should have cleanupAfter cleared');
  } finally {
    await db.terminate();
    await deleteApp(app);
  }
});


test('real local Firestore emulator: stale admin claims and enrollment cannot grant client access', { skip: !safe ? 'Start a loopback-only Firestore emulator first.' : false }, async () => {
  const id = randomUUID().replaceAll('-', '');
  const uid = `former_${id}`;
  const app = initializeApp({ projectId: 'demo-patchup-verification' }, `stale-${id}`);
  const db = getFirestore(app);
  const clientApp = initClientApp({ projectId: 'demo-patchup-verification', apiKey: 'fake-key' }, `stale-client-${id}`);
  const clientDb = getClientFirestore(clientApp);
  const [h, port] = host.split(':');
  connectFirestoreEmulator(clientDb, h, Number(port), { mockUserToken: { sub: uid, email: 'former@example.test', email_verified: true, admin: true } });
  try {
    await db.collection('admins').doc(uid).set({ uid, email: 'former@example.test' });
    await db.collection('adminAudit').doc(id).set({ event: 'private' });
    await db.collection('reports').doc(id).set({ status: 'awaiting_admin_review' });
    await db.collection('submissions').doc(id).set({ userId: 'different-user' });
    await db.collection('submissions').doc(`own_${id}`).set({ userId: uid });
    await db.collection('reportMail').doc(id).set({reportId:id,private:true});
    await db.collection('potholeCases').doc(id).set({userId:uid});
    for (const [collection, key] of [['admins', uid], ['adminAudit', id], ['reports', id], ['reportMail', id], ['potholeCases', id], ['submissions', id]]) {
      await assert.rejects(clientGetDoc(clientDoc(clientDb, collection, key)), (err: { code?: string }) => err.code === 'permission-denied');
    }
    for (const collection of ['reportMail','potholeCases']) await assert.rejects(clientSetDoc(clientDoc(clientDb,collection,id),{fake:true}),(err:{code?:string})=>err.code==='permission-denied');
    assert.equal((await clientGetDoc(clientDoc(clientDb, 'submissions', `own_${id}`))).exists(), true);
  } finally {
    await deleteClientApp(clientApp);
    await db.terminate();
    await deleteApp(app);
  }
});

test('real local Firestore emulator: ordinary notices remain readable; agency notices and raw potholes stay private', {skip:!safe?'Start a loopback-only Firestore emulator first.':false}, async()=>{
  const id=randomUUID().replaceAll('-',''),uid=`u_${id}`;
  const app=initializeApp({projectId:'demo-patchup-verification'},`private-${id}`),db=getFirestore(app);
  const clientApp=initClientApp({projectId:'demo-patchup-verification',apiKey:'fake-key'},`private-client-${id}`),clientDb=getClientFirestore(clientApp);
  const [h,port]=host.split(':');connectFirestoreEmulator(clientDb,h,Number(port),{mockUserToken:{sub:uid,email:'test@example.test',email_verified:true}});
  try {
    const notices=db.collection('notifications').doc(uid).collection('items');
    await Promise.all([notices.doc('social').set({uid,type:'friend_request'}),notices.doc('agency').set({uid,type:'report_status',body:'agency case'}),notices.doc('repair').set({uid,type:'confirmed_repair'}),db.collection('potholes').doc(id).set({primaryContributorUid:uid,status:'reported',reportId:'secret'}),db.collection('reports').doc(id).set({status:'submitted'})]);
    const {collection,query,where,getDocs}=await import('firebase/firestore');
    const visible=await getDocs(query(collection(clientDb,'notifications',uid,'items'),where('uid','==',uid),where('type','in',['friend_request','friend_accepted','badge_unlocked','leaderboard_milestone'])));
    assert.deepEqual(visible.docs.map(d=>d.id),['social']);
    assert.equal((await clientGetDoc(clientDoc(clientDb,'notifications',uid,'items','social'))).exists(),true);
    for(const key of ['agency','repair'])await assert.rejects(clientGetDoc(clientDoc(clientDb,'notifications',uid,'items',key)),(err:{code?:string})=>err.code==='permission-denied');
    for(const col of ['potholes','reports'])await assert.rejects(clientGetDoc(clientDoc(clientDb,col,id)),(err:{code?:string})=>err.code==='permission-denied');
  } finally {await deleteClientApp(clientApp);await db.terminate();await deleteApp(app);}
});

test('real local Firestore emulator: five independently located potholes generate a private report without older data or user notices', {skip:!safe?'Start a loopback-only Firestore emulator first.':false}, async()=>{
  const {evaluateSegmentMembershipAndThreshold}=await import('../server/segments.ts');
  const {LOCATION_POLICY_VERSION,NEW_REPORT_GROUP_VERSION}=await import('../server/locationPolicy.ts');
  const id=randomUUID().replaceAll('-',''),uid=`u_${id}`,street=`Test ${id.slice(0,8)} St`,normalizedStreet=street.toLowerCase();
  const app=initializeApp({projectId:'demo-patchup-verification'},`draft-${id}`),db=getFirestore(app);
  const prior=process.env.PATCHUP_LOCATION_HISTORY_AUDITED;process.env.PATCHUP_LOCATION_HISTORY_AUDITED='false';
  try {
    await db.collection('streetSegments').doc(`old_${id}`).set({streetName:street,normalizedStreet,status:'active',jurisdiction:'atldot',anchorLat:33.75,anchorLng:-84.39,currentCycleDistinctCount:99});
    const ids=Array.from({length:5},(_,i)=>`pot_${id}_${i}`);
    let reportId='';
    for(let i=0;i<ids.length;i++){
      await db.collection('potholes').doc(ids[i]).set({streetName:street,normalizedStreet,formattedAddress:street,city:'Atlanta',state:'GA',lat:33.75+i*0.0003,lng:-84.39,coordinateSource:'manual_pin',streetSource:'user_observed',locationPolicyVersion:LOCATION_POLICY_VERSION,jurisdiction:'atldot',status:'accepted',verificationStatus:'accepted',primaryContributorUid:uid,primaryMediaId:`med_${id}_${i}`});
      const result=await evaluateSegmentMembershipAndThreshold(db,ids[i]);assert.equal(result.reportCreated,i===4);if(i===4)reportId=result.reportId!;
    }
    const report=(await db.collection('reports').doc(reportId).get()).data()!;
    assert.equal(report.reportGroupVersion,NEW_REPORT_GROUP_VERSION);assert.equal(report.status,'awaiting_admin_review');assert.deepEqual([...report.snapshotPotholeIds].sort(),ids);assert.notEqual(report.segmentId,`old_${id}`);
    assert.equal((await db.collection('notifications').doc(uid).collection('items').get()).empty,true);
    assert.equal((await evaluateSegmentMembershipAndThreshold(db,ids[4])).reportCreated,false);
  } finally {if(prior===undefined)delete process.env.PATCHUP_LOCATION_HISTORY_AUDITED;else process.env.PATCHUP_LOCATION_HISTORY_AUDITED=prior;await db.terminate();await deleteApp(app);}
});

test('account deletion removes personal records, retains only approved privacy-processed media, and blocks stale writes', {skip: !safe ? 'Loopback emulator required.' : false}, async () => {
  const {deleteUserAccountAndPersonalData}=await import('../server/account.ts');
  const {accountDeletionRef}=await import('../server/accountDeletionFence.ts');
  const {saveAccountConsent}=await import('../server/consent.ts');
  const {PHOTO_PRIVACY_VERSION}=await import('../server/photoPrivacy.ts');
  const id=randomUUID().replaceAll('-',''),uid=`u_${id}`,other=`o_${id}`;
  const app=initializeApp({projectId:'demo-patchup-verification'},`delete-${id}`),db=getFirestore(app);
  const clientApp=initClientApp({projectId:'demo-patchup-verification',apiKey:'fake-key'},`delete-client-${id}`),clientDb=getClientFirestore(clientApp);
  const [h,port]=host.split(':');connectFirestoreEmulator(clientDb,h,Number(port),{mockUserToken:{sub:uid,email:'test@example.test',email_verified:true}});
  const med=`med_${id}`,bad=`med_bad_${id}`,pot=`pot_${id}`,sub=`sub_${id}`,pair=[uid,other].sort().join('__');
  const hash='a'.repeat(64);let fail=true;
  const auth={deleteUser:async (target:string)=>{assert.equal(target,uid);if(fail)throw new Error('synthetic Auth failure');}} as unknown as import('firebase-admin/auth').Auth;
  try {
    await Promise.all([
      db.doc(`users/${uid}`).set({uid,username:'tester',displayName:'Tester'}),
      db.doc(`admins/${uid}`).set({uid}),
      db.doc(`activityFeed/${id}`).set({actorUid:uid,actorUsername:'tester'}),
      db.doc(`friendships/${pair}`).set({participantUids:[uid,other]}),
      db.doc(`notifications/${other}/items/${id}`).set({uid:other,type:'friend_request',relatedId:pair,body:'@tester'}),
      db.doc(`potholes/${pot}`).set({primaryContributorUid:uid,primaryMediaId:med,status:'accepted',verificationStatus:'accepted',lat:33.75,lng:-84.39,streetName:'Example St',streetSource:'user_observed',locationPolicyVersion:'independent-v1'}),
      db.doc(`submissions/${sub}`).set({userId:uid,potholeId:pot,mediaId:med,duplicateStatus:'distinct',notes:'private',lat:33.75,lng:-84.39}),
      db.doc(`mediaObjects/${med}`).set({ownerId:uid,state:'ready',contentType:'image/jpeg',sanitizerVersion:SANITIZER_VERSION,privacyVersion:PHOTO_PRIVACY_VERSION,imageHash:hash,...redactionFields(hash)}),
      db.doc(`mediaObjects/${bad}`).set({ownerId:uid,state:'ready',contentType:'image/jpeg'}),
    ]);
    const {serverTimestamp}=await import('firebase/firestore');
    const accountRef=clientDoc(clientDb,'users',uid,'private','account');
    const accountData=()=>({uid,email:'test@example.test',notificationsEnabled:true,createdAt:serverTimestamp(),updatedAt:serverTimestamp()});
    // Positive control: the exact client create must work before the fence exists.
    await clientSetDoc(accountRef,accountData());
    assert.equal((await db.doc(`users/${uid}/private/account`).get()).exists,true);
    await saveAccountConsent(db,uid);
    await assert.rejects(deleteUserAccountAndPersonalData({serverDb:db,adminAuth:auth,uid}),/Authentication account deletion failed/);
    assert.equal((await accountDeletionRef(db,uid).get()).exists,true);
    await assert.rejects(saveAccountConsent(db,uid),/deletion/);
    assert.equal((await db.doc(`accountDeletionLocks/${uid}`).get()).exists,true);
    assert.equal((await db.doc(`users/${uid}/private/account`).get()).exists,false);
    await assert.rejects(clientSetDoc(accountRef,accountData()),(e:{code?:string})=>e.code==='permission-denied');
    await assert.rejects(clientSetDoc(clientDoc(clientDb,'users',uid),{uid,username:'tester',displayName:'Tester',joinedAt:serverTimestamp(),updatedAt:serverTimestamp(),distinctPotholeCount:0,evidenceCount:0,unlockedBadgesCount:0,showOnLeaderboard:true,shareNeighborhood:true}),(e:{code?:string})=>e.code==='permission-denied');
    fail=false;
    assert.equal((await deleteUserAccountAndPersonalData({serverDb:db,adminAuth:auth,uid})).authDeleted,true);
    assert.ok((await db.doc(`accountDeletionLocks/${uid}`).get()).data()?.expiresAt);
    await assert.rejects(clientSetDoc(accountRef,accountData()),(e:{code?:string})=>e.code==='permission-denied');
    for(const path of [`users/${uid}`,`users/${uid}/private/account`,`users/${uid}/private/consent`,`admins/${uid}`,`activityFeed/${id}`,`friendships/${pair}`,`notifications/${other}/items/${id}`,`mediaObjects/${bad}`]) assert.equal((await db.doc(path).get()).exists,false,path);
    assert.equal((await db.doc(`mediaObjects/${med}`).get()).data()?.ownerId,'deleted_contributor');
    assert.equal((await db.doc(`potholes/${pot}`).get()).data()?.lat,33.75);
    const retained=(await db.doc(`submissions/${sub}`).get()).data();assert.equal(retained?.userId,'deleted_contributor');assert.equal(retained?.notes,undefined);
  } finally {await deleteClientApp(clientApp);await db.terminate();await deleteApp(app);}
});
