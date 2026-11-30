import type { Express, Request, Response } from 'express';
import { FieldValue, type Firestore, type Transaction, type DocumentReference } from 'firebase-admin/firestore';
import { randomUUID } from 'node:crypto';
import { SAFE_ID, MAX_SENDS, canFollowUp, draftDigest, followUpDay, holidaySet, mimeMessage, validateDraft, type MailDraft } from './reportMailPolicy.ts';
import { gmailClient, gmailConfigured, inspectThread, type GmailMessage } from './reportGmail.ts';

type Actor = {uid:string;email:string};
type Attempt = {messageId:string;startedAt:number;kind:'initial'|'followup';digest:string;mailbox:string;actorUid:string};
type Delivery = {messageId:string;gmailMessageId:string;sentAt:number;kind:'initial'|'followup'};
type MailRecord = {reportId:string;streetName:string;mailbox:string;digest:string;threadId?:string;deliveries:Delivery[];pending?:Attempt;lastCheckedAt?:number;hasReply?:boolean;otherSent?:boolean;lastReplyAt?:number;uncertain?:boolean};
export class ReportMailError extends Error { status:number; constructor(status:number,message:string){super(message);this.status=status;} }
type Dependencies = {requireAdmin:(req:Request,res:Response)=>Promise<{actor:Actor}|null>;getDb:()=>Firestore|null;prepareDraft:(id:string,allowSent?:boolean)=>Promise<MailDraft>};
function reject(message:string,status=409):never {throw new ReportMailError(status,message);}
const holidays=()=>holidaySet(process.env.PATCHUP_REPORT_HOLIDAYS||'');
const lastDelivery=(m:MailRecord)=>m.deliveries.at(-1);
const eligibleStatus=(status:unknown)=>status==='ready_for_submission'||status==='submitted';
function audit(db:Firestore,tx:Transaction,actor:Actor,id:string,action:string,reason:string){
  const ref=db.collection('adminAudit').doc('mail_'+randomUUID());
  tx.set(ref,{eventId:ref.id,auditPolicyVersion:'admin-history-v2',actorUid:actor.uid,actorEmail:actor.email,action,targetType:'report',targetId:id,reason,createdAt:FieldValue.serverTimestamp()});
}
function view(m:MailRecord, status:unknown, now=Date.now()) {
  const last=lastDelivery(m);
  const configured=gmailConfigured() && m.mailbox.toLowerCase()===String(process.env.PATCHUP_REPORT_FROM_EMAIL||'').toLowerCase();
  const next=last?followUpDay(last.sentAt,holidays()):null;
  return {reportId:m.reportId,streetName:m.streetName,mailbox:m.mailbox,agencyStatus:status||'unknown',configured,threadId:m.threadId||null,deliveries:m.deliveries.map(d=>({kind:d.kind,sentAt:d.sentAt})),pending:!!m.pending,uncertain:!!m.uncertain,hasReply:!!m.hasReply,otherSent:!!m.otherSent,lastCheckedAt:m.lastCheckedAt||null,lastReplyAt:m.lastReplyAt||null,nextFollowUpDay:next,followUpAvailable:!!(configured&&last&&!m.pending&&m.lastCheckedAt&&eligibleStatus(status)&&!m.otherSent&&canFollowUp(last.sentAt,now,!!m.hasReply,holidays(),m.deliveries.length))};
}
function mailError(res:Response,e:unknown){
  if(e instanceof ReportMailError){res.status(e.status).json({error:e.message});return;}
  // Do not expose provider responses, OAuth credentials, database records, or message bodies.
  res.status(503).json({error:'Mail operation could not be verified. Refresh the record before taking another action.'});
}
async function finish(db:Firestore,ref:DocumentReference,attempt:Attempt,msg:GmailMessage,actor:Actor){
  await db.runTransaction(async tx=>{
    const current=(await tx.get(ref)).data() as MailRecord|undefined;
    if(!current||current.pending?.messageId!==attempt.messageId) reject('Delivery attempt has changed; refresh.');
    if(current.threadId&&current.threadId!==msg.threadId) reject('Gmail returned a different thread; manual reconciliation required.');
    const providerTime=Number(msg.internalDate);
    const sentAt=Number.isFinite(providerTime)&&providerTime>=attempt.startedAt-60_000&&providerTime<=Date.now()?providerTime:Date.now();
    const delivery:Delivery={messageId:attempt.messageId,gmailMessageId:msg.id,sentAt,kind:attempt.kind};
    tx.update(ref,{threadId:msg.threadId,deliveries:[...current.deliveries,delivery],pending:FieldValue.delete(),uncertain:false,lastCheckedAt:FieldValue.delete(),hasReply:false,otherSent:false,lastReplyAt:FieldValue.delete(),updatedAt:FieldValue.serverTimestamp()});
    audit(db,tx,actor,current.reportId,attempt.kind==='initial'?'report_email_sent':'report_email_escalated','Gmail delivery confirmed; external agency status unchanged.');
  });
}

export function registerReportMailRoutes(app:Express,deps:Dependencies){
  const {requireAdmin,getDb,prepareDraft}=deps;
  async function context(req:Request,res:Response){
    const auth=await requireAdmin(req,res);if(!auth)return null;
    res.set('Cache-Control','private, no-store');
    const db=getDb();if(!db){res.status(503).json({error:'Reporting database unavailable.'});return null;}
    return {db,actor:auth.actor};
  }
  app.get('/api/admin/report-mail',async(req,res)=>{
    const ctx=await context(req,res);if(!ctx)return;
    try{
      const cursor=typeof req.query.cursor==='string'?req.query.cursor:'';
      if(cursor&&!SAFE_ID.test(cursor))reject('Invalid cursor.',400);
      let q:FirebaseFirestore.Query=ctx.db.collection('reportMail').orderBy('__name__');
      if(cursor)q=q.startAfter(cursor);
      const snap=await q.limit(11).get();const docs=snap.docs.slice(0,10);
      const reports=docs.length?await ctx.db.getAll(...docs.map(d=>ctx.db.collection('reports').doc(d.id))):[];
      res.json({configured:gmailConfigured(),items:docs.map((d,i)=>view(d.data() as MailRecord,reports[i]?.data()?.status)),nextCursor:snap.size>10?docs.at(-1)!.id:null});
    }catch(e){mailError(res,e);}
  });
  app.get('/api/admin/report-mail/:reportId',async(req,res)=>{
    const ctx=await context(req,res);if(!ctx)return;
    try{
      const id=req.params.reportId;if(!SAFE_ID.test(id))reject('Invalid report ID.',400);
      const [mail,report]=await Promise.all([ctx.db.collection('reportMail').doc(id).get(),ctx.db.collection('reports').doc(id).get()]);
      if(!report.exists)reject('Report not found.',404);
      res.json({configured:gmailConfigured(),item:mail.exists?view(mail.data() as MailRecord,report.data()?.status):null});
    }catch(e){mailError(res,e);}
  });
  app.post('/api/admin/report-mail/:reportId/check',async(req,res)=>{
    const ctx=await context(req,res);if(!ctx)return;
    try{
      const id=req.params.reportId;if(!SAFE_ID.test(id))reject('Invalid report ID.',400);
      const ref=ctx.db.collection('reportMail').doc(id);const m=(await ref.get()).data() as MailRecord|undefined;
      if(!m||!m.threadId||m.pending)reject('A confirmed send is required before checking replies.');
      const last=lastDelivery(m);if(!last)reject('No confirmed send.');
      const gmail=await gmailClient();if(gmail.from!==m.mailbox.toLowerCase())reject('Shared mailbox changed.');
      const result=inspectThread(await gmail.thread(m.threadId),last.gmailMessageId);
      const now=Date.now();
      const latest=await ctx.db.runTransaction(async tx=>{
        const current=(await tx.get(ref)).data() as MailRecord|undefined;
        if(!current||current.pending||lastDelivery(current)?.gmailMessageId!==last.gmailMessageId)reject('Mail record changed. Refresh and check again.');
        const report=(await tx.get(ctx.db.collection('reports').doc(id))).data();
        // Once observed, an inbound response or external sent message cannot become "no reply" by deleting mail.
        const updated={...current,lastCheckedAt:now,hasReply:!!current.hasReply||result.hasReply,otherSent:!!current.otherSent||result.otherSent,lastReplyAt:Math.max(current.lastReplyAt||0,result.history[0]?.receivedAt||0)};
        tx.update(ref,{lastCheckedAt:updated.lastCheckedAt,hasReply:updated.hasReply,otherSent:updated.otherSent,lastReplyAt:updated.lastReplyAt});
        return view(updated,report?.status);
      });
      res.json({item:latest,replies:result.history});
    }catch(e){mailError(res,e);}
  });
  app.post('/api/admin/report-mail/:reportId/send',async(req,res)=>{
    const ctx=await context(req,res);if(!ctx)return;
    const {db,actor}=ctx;
    try{
      const id=req.params.reportId;if(!SAFE_ID.test(id))reject('Invalid report ID.',400);
      if(req.body?.confirmed!==true||!['initial','followup'].includes(req.body?.kind))reject('Explicit send confirmation required.',400);
      const kind=req.body.kind as Attempt['kind'];
      const reportRef=db.collection('reports').doc(id),ref=db.collection('reportMail').doc(id);
      const [reportSnap,mailSnap]=await Promise.all([reportRef.get(),ref.get()]);
      const report=reportSnap.data(),m=mailSnap.data() as MailRecord|undefined;
      if(!report||!eligibleStatus(report.status)||(kind==='initial'&&report.status!=='ready_for_submission'))reject('Report is not eligible for email delivery.');
      if(kind==='initial'&&mailSnap.exists)reject('An email record already exists. Do not send a duplicate.');
      if(kind==='followup'&&(!m||m.pending||!m.threadId||m.hasReply||m.otherSent||!lastDelivery(m)))reject('Follow-up is not available.');
      if(!gmailConfigured())reject('Gmail is disabled or not configured.',503);
      const holidayDates=holidays();
      const draft=await prepareDraft(id,kind==='followup');validateDraft(draft);
      const digest=draftDigest(draft);
      // The prior digest binds the original street, coordinates, text and exact sanitized bytes.
      // A changed/removed photo must be reviewed manually instead of silently substituting evidence.
      if(kind==='followup'&&m?.digest!==digest)reject('Original evidence has changed. Review manually in the shared mailbox.');
      const gmail=await gmailClient();if(draft.from.toLowerCase()!==gmail.from||(m&&m.mailbox.toLowerCase()!==gmail.from))reject('Configured shared mailbox does not match this report.');
      let parent:string|undefined;
      if(kind==='followup'&&m){
        const last=lastDelivery(m)!;
        if(!canFollowUp(last.sentAt,Date.now(),!!m.hasReply,holidayDates,m.deliveries.length))reject('Ten full business days have not elapsed or the follow-up limit was reached.');
        const result=inspectThread(await gmail.thread(m.threadId!),last.gmailMessageId);
        if(result.hasReply||result.otherSent){
          await db.runTransaction(async tx=>{const current=(await tx.get(ref)).data() as MailRecord|undefined;if(current&&!current.pending&&lastDelivery(current)?.gmailMessageId===last.gmailMessageId)tx.update(ref,{hasReply:!!current.hasReply||result.hasReply,otherSent:!!current.otherSent||result.otherSent,lastCheckedAt:Date.now(),lastReplyAt:Math.max(current.lastReplyAt||0,result.history[0]?.receivedAt||0)});});
          reject('A reply or another outgoing message exists in Gmail. Review it before taking further action.');
        }
        parent=result.parent;if(!parent)reject('Original Gmail Message-ID unavailable.');
      }
      const attempt:Attempt={messageId:`<patchup.${randomUUID()}@${gmail.from.split('@')[1]}>`,startedAt:Date.now(),kind,digest,mailbox:gmail.from,actorUid:actor.uid};
      const raw=mimeMessage(draft,attempt.messageId,randomUUID(),parent);
      // Persist a durable lock BEFORE the irreversible external send. Never automatically retry.
      await db.runTransaction(async tx=>{
        const [r,c]=await Promise.all([tx.get(reportRef),tx.get(ref)]);
        if(!r.exists||!r.updateTime?.isEqual(reportSnap.updateTime!)||!eligibleStatus(r.data()?.status))reject('Report changed during preparation. Review again.');
        if(kind==='initial'){
          if(c.exists)reject('Another administrator started this send.');
          tx.create(ref,{reportId:id,streetName:draft.streetName.slice(0,128),mailbox:gmail.from,digest,deliveries:[],pending:attempt,uncertain:false,createdAt:FieldValue.serverTimestamp(),updatedAt:FieldValue.serverTimestamp()});
        }else{
          const current=c.data() as MailRecord|undefined;
          if(!current||current.pending||current.hasReply||current.otherSent||current.digest!==digest||current.deliveries.length>=MAX_SENDS||lastDelivery(current)?.gmailMessageId!==lastDelivery(m!)?.gmailMessageId)reject('Another administrator changed the email record.');
          tx.update(ref,{pending:attempt,uncertain:false,updatedAt:FieldValue.serverTimestamp()});
        }
        audit(db,tx,actor,id,'report_email_attempt','Administrator authorized a community report email.');
      });
      try{
        const msg=await gmail.send(raw,kind==='followup'?m?.threadId:undefined);
        await finish(db,ref,attempt,msg,actor);
      }catch{
        // Even a timeout may mean Gmail accepted the mail. Leave lock in place and reconcile by Message-ID.
        await db.runTransaction(async tx=>{const current=(await tx.get(ref)).data() as MailRecord|undefined;if(current?.pending?.messageId===attempt.messageId){tx.update(ref,{uncertain:true,updatedAt:FieldValue.serverTimestamp()});audit(db,tx,actor,id,'report_email_uncertain','Delivery outcome uncertain; do not retry until reconciled.');}}).catch(()=>{});
        reject('Delivery outcome uncertain. Do not resend. Check the shared mailbox and use Reconcile delivery.',503);
      }
      res.json({ok:true});
    }catch(e){mailError(res,e);}
  });
  app.post('/api/admin/report-mail/:reportId/reconcile',async(req,res)=>{
    const ctx=await context(req,res);if(!ctx)return;
    try{
      const id=req.params.reportId;if(!SAFE_ID.test(id))reject('Invalid report ID.',400);
      const ref=ctx.db.collection('reportMail').doc(id);const m=(await ref.get()).data() as MailRecord|undefined;
      if(!m?.pending)reject('No pending delivery to reconcile.');
      if(Date.now()-m.pending.startedAt<120_000)reject('Delivery may still be in progress. Check again after two minutes.');
      const gmail=await gmailClient();if(gmail.from!==m.pending.mailbox)reject('Shared mailbox changed.');
      const msg=await gmail.reconcile(m.pending.messageId);
      if(!msg)reject('No unique matching sent message found. Delivery remains locked; review the shared mailbox manually.');
      await finish(ctx.db,ref,m.pending,msg,ctx.actor);res.json({ok:true});
    }catch(e){mailError(res,e);}
  });
}
