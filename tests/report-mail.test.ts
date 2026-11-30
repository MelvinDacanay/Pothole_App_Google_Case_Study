import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ATL311, atlantaDay, followUpDay, holidaySet, canFollowUp, draftDigest, mimeMessage, validateDraft, type MailDraft } from '../server/reportMailPolicy.ts';
import { gmailConfigured, inspectThread, type GmailMessage } from '../server/reportGmail.ts';
const ms=(iso:string)=>Date.parse(iso);
const draft=():MailDraft=>({reportId:'report_1',status:'ready_for_submission',streetName:'Example Street',from:'patchup@example.test',to:ATL311,subject:'Pothole Report - Example Street - PatchUp',body:'PatchUp independent community initiative\n33.750000, -84.390000',warnings:[],attachments:Array.from({length:5},(_,i)=>({number:i+1,filename:`pothole-${i+1}.jpg`,url:'/api/media/test'})),files:Array.from({length:5},(_,i)=>({number:i+1,buffer:Buffer.from(`synthetic-image-${i}`),contentType:'image/jpeg'}))});
test('ten full Atlanta weekdays; optional closure calendar and daylight saving boundaries',()=>{
  const sent=ms('2026-11-02T16:00:00Z');
  assert.equal(followUpDay(sent),'2026-11-17');
  assert.equal(followUpDay(sent,holidaySet('2026-11-11')),'2026-11-18');
  assert.equal(atlantaDay(ms('2026-03-09T03:59:00Z')),'2026-03-08');
  assert.equal(canFollowUp(sent,ms('2026-11-17T04:59:00Z'),false,new Set(),1),false);
  assert.equal(canFollowUp(sent,ms('2026-11-17T05:00:00Z'),false,new Set(),1),true);
  assert.equal(canFollowUp(sent,ms('2026-11-18T15:00:00Z'),true,new Set(),1),false);
  assert.equal(canFollowUp(sent,ms('2026-11-18T15:00:00Z'),false,new Set(),10),false);
  assert.throws(()=>holidaySet('2026-02-31'));
});
test('Gmail stays disabled without explicit enablement and credentials',()=>{
  assert.equal(gmailConfigured({}),false);
  assert.equal(gmailConfigured({PATCHUP_GMAIL_ENABLED:'true'}),false);
  assert.equal(gmailConfigured({PATCHUP_GMAIL_ENABLED:'false',PATCHUP_REPORT_FROM_EMAIL:'test@example.test',PATCHUP_GMAIL_CLIENT_ID:'test',PATCHUP_GMAIL_CLIENT_SECRET:'test',PATCHUP_GMAIL_REFRESH_TOKEN:'test'}),false);
});
test('MIME uses fixed ATL311 recipient and five attachments; escalation stays in thread',()=>{
  const d=draft();const id='<patchup.abc@example.test>',parent='<previous@example.test>';
  const raw=Buffer.from(mimeMessage(d,id,'abc-123',parent),'base64url').toString();
  assert.match(raw,/To: atl311@atlantaga\.gov\r\n/);assert.match(raw,/In-Reply-To: <previous@example.test>/);assert.match(raw,/References: <previous@example.test>/);
  assert.equal((raw.match(/Content-Disposition: attachment/g)||[]).length,5);
  assert.doesNotMatch(raw,/userId|contributorUid|Authorization:/);
  const text=raw.split('Content-Transfer-Encoding: base64\r\n\r\n')[1].split('\r\n--abc-123')[0];
  assert.match(Buffer.from(text,'base64').toString(),/escalate this report/);
  assert.throws(()=>validateDraft({...d,to:'different@example.test'}));assert.throws(()=>validateDraft({...d,warnings:['unverified']}));assert.throws(()=>validateDraft({...d,files:d.files.slice(0,4)}));
  assert.throws(()=>validateDraft({...d,files:d.files.map(f=>({...f,buffer:Buffer.from('duplicate')}))}));
  const digest=draftDigest(d);assert.notEqual(digest,draftDigest({...d,body:'changed'}));assert.notEqual(digest,draftDigest({...d,files:d.files.map((f,i)=>i?f:{...f,buffer:Buffer.from('new')} )}));
});
const sent:GmailMessage={id:'sent1',threadId:'thread1',labelIds:['SENT'],internalDate:'1000',payload:{headers:[{name:'Message-ID',value:'<prior@example.test>'}]}};
const reply:GmailMessage={id:'reply1',threadId:'thread1',labelIds:['INBOX'],internalDate:'1001',snippet:'Possible reply',payload:{headers:[{name:'From',value:'atl311@atlantaga.gov'}]}};
test('thread inspection blocks escalation on replies, bounces, ambiguous dates or manual outbound mail',()=>{
  assert.equal(inspectThread([sent],'sent1').hasReply,false);
  assert.equal(inspectThread([sent,reply],'sent1').hasReply,true);
  assert.equal(inspectThread([sent,{...reply,internalDate:'bad'}],'sent1').hasReply,true);
  assert.equal(inspectThread([sent,{...reply,labelIds:['DRAFT']}],'sent1').hasReply,false);
  assert.equal(inspectThread([sent,{...reply,labelIds:['SENT']}],'sent1').otherSent,true);
  assert.throws(()=>inspectThread([reply],'sent1'));
});
const read=(p:string)=>readFileSync(new URL('../'+p,import.meta.url),'utf8');
test('resident case endpoints and navigation are retired; Gmail stays behind existing admin authorization and private rules',()=>{
  assert.doesNotMatch(read('server.ts'),/registerCaseRoutes|\/api\/cases\//);
  assert.doesNotMatch(read('src/App.tsx')+read('src/components/AppShell.tsx')+read('src/views/MapView.tsx'),/My Cases|onOpenCase|CaseDetailView|Track official ATL311/);
  assert.match(read('firestore.rules'),/match \/reportMail\/\{reportId\} \{ allow read, write: if false; \}/);
  const routes=read('server/reportMailRoutes.ts');assert.match(routes,/await requireAdmin\(req,res\)/);assert.match(routes,/tx.create\(ref/);assert.match(routes,/await gmail.send/);assert.match(routes,/if\(req.body\?\.confirmed!==true/);assert.doesNotMatch(routes,/adminTransitionReportStatus|collection\('potholes'\)/);
  assert.match(read('server.ts'),/registerReportMailRoutes\(app,\{requireAdmin,getDb:getServerFirestore,prepareDraft:prepareReportMail\}\)/);
});
