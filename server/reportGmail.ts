import { MAIL_ID } from './reportMailPolicy.ts';

export type GmailMessage = { id:string; threadId:string; labelIds?:string[]; internalDate?:string; snippet?:string; payload?:{headers?:{name:string;value:string}[]} };
type GmailThread = { id:string; messages?:GmailMessage[] };
export const header = (m:GmailMessage, key:string) => m.payload?.headers?.find(h=>h.name.toLowerCase()===key.toLowerCase())?.value || '';
const address=(s:string)=>((/<([^<>]+)>\s*$/.exec(s)?.[1]||s).trim().toLowerCase());
export function gmailConfigured(env=process.env):boolean {
  return env.PATCHUP_GMAIL_ENABLED==='true' && /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9.-]+\.[a-z]{2,}$/i.test(env.PATCHUP_REPORT_FROM_EMAIL||'') && !!env.PATCHUP_GMAIL_CLIENT_ID && !!env.PATCHUP_GMAIL_CLIENT_SECRET && !!env.PATCHUP_GMAIL_REFRESH_TOKEN;
}
async function json<T>(url:string, init:RequestInit):Promise<T> {
  const r=await fetch(url,{...init,signal:AbortSignal.timeout(25_000),redirect:'error'});
  if(!r.ok) throw new Error(`Gmail request unsuccessful (${r.status}).`);
  return await r.json() as T;
}
export async function gmailClient() {
  if(!gmailConfigured()) throw new Error('Shared Gmail is not configured or is disabled.');
  const from=process.env.PATCHUP_REPORT_FROM_EMAIL!.toLowerCase();
  const token=await json<{access_token?:string}>('https://oauth2.googleapis.com/token',{method:'POST',body:new URLSearchParams({client_id:process.env.PATCHUP_GMAIL_CLIENT_ID!,client_secret:process.env.PATCHUP_GMAIL_CLIENT_SECRET!,refresh_token:process.env.PATCHUP_GMAIL_REFRESH_TOKEN!,grant_type:'refresh_token'})});
  if(!token.access_token) throw new Error('Gmail OAuth authorization unavailable.');
  const call=<T>(path:string,init:RequestInit={})=>json<T>('https://gmail.googleapis.com/gmail/v1/users/me/'+path,{...init,headers:{Authorization:`Bearer ${token.access_token}`,'Content-Type':'application/json'}});
  const profile=await call<{emailAddress:string}>('profile');
  if(profile.emailAddress?.toLowerCase()!==from) throw new Error('Gmail account does not match configured shared reporting mailbox.');
  return {
    from,
    async send(raw:string,threadId?:string){
      const result=await call<GmailMessage>('messages/send',{method:'POST',body:JSON.stringify({raw,...(threadId?{threadId}:{})})});
      if(!MAIL_ID.test(result.id)||!MAIL_ID.test(result.threadId)||(threadId&&result.threadId!==threadId)) throw new Error('Gmail delivery result requires reconciliation.');
      return result;
    },
    async thread(threadId:string){
      if(!MAIL_ID.test(threadId)) throw new Error('Invalid Gmail thread.');
      const query=new URLSearchParams({format:'full',fields:'id,messages(id,threadId,labelIds,internalDate,snippet,payload(headers))'});
      const result=await call<GmailThread>('threads/'+encodeURIComponent(threadId)+'?'+query);
      if(result.id!==threadId||!Array.isArray(result.messages))throw new Error('Unable to verify Gmail thread.');
      return result.messages;
    },
    async reconcile(messageId:string){
      const query=new URLSearchParams({q:`in:sent rfc822msgid:${messageId.replace(/[<>]/g,'')}`,maxResults:'10',includeSpamTrash:'true'});
      const list=await call<{messages?:{id:string}[];nextPageToken?:string}>('messages?'+query);
      if(list.nextPageToken || (list.messages?.length||0)!==1) return null;
      const id=list.messages![0].id;
      if(!MAIL_ID.test(id)) return null;
      const m=await call<GmailMessage>('messages/'+encodeURIComponent(id)+'?format=metadata&metadataHeaders=Message-ID&metadataHeaders=From&metadataHeaders=To');
      return m.id===id&&MAIL_ID.test(m.threadId)&&m.labelIds?.includes('SENT')&&header(m,'Message-ID')===messageId&&address(header(m,'From'))===from&&address(header(m,'To'))==='atl311@atlantaga.gov'?m:null;
    }
  };
}

export function inspectThread(messages:GmailMessage[], lastMessageId:string) {
  const last=messages.find(m=>m.id===lastMessageId&&m.labelIds?.includes('SENT'));
  if(!last || !Number.isFinite(Number(last.internalDate)) || Number(last.internalDate)<=0) throw new Error('Last sent message not found in Gmail thread.');
  // Any inbound message is a possible reply, including delivery failure or automatic acknowledgment.
  // Do not infer an agency case status from an email header or snippet.
  const incoming=messages.filter(m=>m.id!==lastMessageId&&!m.labelIds?.includes('SENT')&&!m.labelIds?.includes('DRAFT'));
  const otherSent=messages.some(m=>m.id!==lastMessageId&&m.labelIds?.includes('SENT')&&Number(m.internalDate)>=Number(last.internalDate));
  const ambiguous=incoming.some(m=>!Number.isFinite(Number(m.internalDate))||Number(m.internalDate)<=0);
  const replies=incoming.filter(m=>Number(m.internalDate)>=Number(last.internalDate)).map(m=>({id:m.id,from:header(m,'From').slice(0,300),subject:header(m,'Subject').slice(0,300),snippet:String(m.snippet||'').slice(0,800),receivedAt:Number(m.internalDate)})).sort((a,b)=>b.receivedAt-a.receivedAt);
  const history=incoming.filter(m=>Number.isFinite(Number(m.internalDate))&&Number(m.internalDate)>0).map(m=>({id:m.id,from:header(m,'From').slice(0,300),subject:header(m,'Subject').slice(0,300),snippet:String(m.snippet||'').slice(0,800),receivedAt:Number(m.internalDate)})).sort((a,b)=>b.receivedAt-a.receivedAt);
  return {hasReply:replies.length>0||ambiguous,otherSent,history:history.slice(0,30),parent:header(last,'Message-ID'),sentAt:Number(last.internalDate)};
}
