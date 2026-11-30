import { createHash } from 'node:crypto';

export const ATL311 = 'atl311@atlantaga.gov';
export const FOLLOW_UP_DAYS = 10;
export const MAX_SENDS = 10;
export const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;
export const MAIL_ID = /^[A-Za-z0-9_-]{1,128}$/;
export type ReportAttachment = { number: number; buffer: Buffer; contentType: string };
export type MailDraft = { from: string; to: string; subject: string; body: string; warnings: string[]; attachments: {number:number;filename:string;url:string|null}[]; files: ReportAttachment[]; reportId:string; status:string; streetName:string };

// The day of sending is day zero. Count whole Atlanta calendar weekdays after it.
// Eligibility begins at 00:00 Atlanta time on the day AFTER the tenth business day.
export function atlantaDay(ms: number): string {
  const parts = new Intl.DateTimeFormat('en-US', {timeZone:'America/New_York',year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(new Date(ms));
  const part = (name:string) => parts.find(p=>p.type===name)?.value;
  return `${part('year')}-${part('month')}-${part('day')}`;
}
export function holidaySet(raw = ''): Set<string> {
  const values = raw.split(',').map(s=>s.trim()).filter(Boolean);
  for (const value of values) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(Date.parse(value)) || new Date(value).toISOString().slice(0,10)!==value) throw new Error('Invalid reporting holiday configuration.');
  }
  return new Set(values);
}
export function followUpDay(sentAt: number, holidays: Set<string> = new Set()): string {
  const date = new Date(atlantaDay(sentAt)+'T00:00:00Z');
  let count = 0;
  while(count < FOLLOW_UP_DAYS) {
    date.setUTCDate(date.getUTCDate()+1);
    const weekday = date.getUTCDay();
    if(weekday!==0 && weekday!==6 && !holidays.has(date.toISOString().slice(0,10))) count++;
  }
  // The tenth business day must finish, and the send button opens on the next business day.
  do { date.setUTCDate(date.getUTCDate()+1); } while ([0,6].includes(date.getUTCDay()) || holidays.has(date.toISOString().slice(0,10)));
  return date.toISOString().slice(0,10);
}
export function canFollowUp(sentAt:number, now:number, hasReply:boolean, holidays:Set<string>, sentCount:number):boolean {
  return Number.isFinite(sentAt) && sentAt>0 && !hasReply && sentCount<MAX_SENDS && atlantaDay(now)>=followUpDay(sentAt,holidays);
}
export function draftDigest(draft: MailDraft): string {
  const hash = createHash('sha256');
  hash.update(JSON.stringify([draft.reportId,draft.from,draft.to,draft.subject,draft.body,draft.files.map(f=>[f.number,f.contentType,createHash('sha256').update(f.buffer).digest('hex')])]));
  return hash.digest('hex');
}
export function validateDraft(draft: MailDraft): void {
  if(draft.to!==ATL311 || draft.warnings.length || draft.attachments.length!==5 || draft.files.length!==5 || draft.files.some((f,i)=>f.number!==i+1 || f.contentType!=='image/jpeg' || !f.buffer.length || f.buffer.length>4_000_000) || new Set(draft.files.map(f=>createHash('sha256').update(f.buffer).digest('hex'))).size!==5) throw new Error('Five distinct approved redacted JPEGs and a warning-free ATL311 draft are required.');
}
export function escalationBody(original: string): string {
  return `Hello ATL311 & Pothole Posse,\n\nWe are following up on our previous PatchUp report below. We have not identified a reply in this email thread after our last message. Would you please provide an update and, if appropriate, escalate this report to the responsible department?\n\nThe original locations and photographic evidence are included again for convenience.\n\nThank you,\nPatchUp\n\n--- Original community report ---\n${original}`;
}
const b64 = (s:string|Buffer) => (typeof s==='string'?Buffer.from(s):s).toString('base64').match(/.{1,76}/g)?.join('\r\n') || '';
const noCRLF = (s:string) => { if(/[\r\n\x00-\x1f]/.test(s)) throw new Error('Invalid mail header.'); return s; };
export function mimeMessage(draft:MailDraft, messageId:string, boundary:string, parentMessageId?:string):string {
  validateDraft(draft);
  if(!/^<patchup\.[a-f0-9-]+@[a-z0-9.-]+>$/i.test(messageId) || !/^[a-f0-9-]+$/i.test(boundary)) throw new Error('Invalid generated message identifiers.');
  if(parentMessageId && !/^<[^<>\s\x00-\x1f]{1,240}>$/.test(parentMessageId)) throw new Error('Invalid original message header.');
  // Fold encoded words without splitting UTF-8 characters (RFC 2047).
  const chunks:string[]=[];let chunk='';
  for(const ch of draft.subject){if(Buffer.byteLength(chunk+ch)>42){chunks.push(chunk);chunk='';}chunk+=ch;}
  if(chunk)chunks.push(chunk);
  const subject=chunks.map(c=>`=?UTF-8?B?${Buffer.from(c).toString('base64')}?=`).join('\r\n ');
  const headers = [`From: ${noCRLF(draft.from)}`,`To: ${ATL311}`,`Subject: ${subject}`,`Message-ID: ${messageId}`,`MIME-Version: 1.0`, ...(parentMessageId?[`In-Reply-To: ${parentMessageId}`,`References: ${parentMessageId}`]:[]),`Content-Type: multipart/mixed; boundary="${boundary}"`];
  const parts = [headers.join('\r\n'),'',`--${boundary}`,'Content-Type: text/plain; charset=UTF-8','Content-Transfer-Encoding: base64','',b64(parentMessageId?escalationBody(draft.body):draft.body)];
  for(const f of draft.files) parts.push(`--${boundary}`,`Content-Type: image/jpeg; name="pothole-${f.number}.jpg"`,'Content-Transfer-Encoding: base64',`Content-Disposition: attachment; filename="pothole-${f.number}.jpg"`,'',b64(f.buffer));
  parts.push(`--${boundary}--`,'');
  return Buffer.from(parts.join('\r\n')).toString('base64url');
}
