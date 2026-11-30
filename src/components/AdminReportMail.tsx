import React, { useEffect, useRef, useState } from 'react';
import { useAuth } from '../context/AuthContext';

type Item = {reportId:string;streetName:string;mailbox:string;agencyStatus:string;configured:boolean;threadId:string|null;deliveries:{kind:'initial'|'followup';sentAt:number}[];pending:boolean;uncertain:boolean;hasReply:boolean;otherSent:boolean;lastCheckedAt:number|null;lastReplyAt:number|null;nextFollowUpDay:string|null;followUpAvailable:boolean};
type Reply = {id:string;from:string;subject:string;snippet:string;receivedAt:number};
type Queue = {configured:boolean;items:Item[];nextCursor:string|null};
type Detail = {configured:boolean;item:Item|null};
const btn='min-h-[44px] px-3 py-2 border border-[#17231d] rounded-md font-bold text-sm disabled:opacity-50 disabled:cursor-not-allowed';
const primary=btn+' bg-[#17231d] text-white';
const date=(n:number|null|undefined)=>n?new Date(n).toLocaleString('en-US',{timeZone:'America/New_York',dateStyle:'medium',timeStyle:'short'})+' ET':'Not checked';
const path=(id:string)=>'/api/admin/report-mail/'+encodeURIComponent(id);
function useMailApi(){
  const {user,isAdmin}=useAuth();
  return async function api<T>(url:string,body?:Record<string,unknown>):Promise<T>{
    if(!user||!isAdmin)throw new Error('Not authorized.');
    const r=await fetch(url,{cache:'no-store',headers:{Authorization:'Bearer '+await user.getIdToken(),'Content-Type':'application/json'},...(body?{method:'POST',body:JSON.stringify(body)}:{})});
    const result=await r.json();
    if(!r.ok)throw new Error(typeof result.error==='string'?result.error:'Unable to verify mail operation.');
    return result as T;
  };
}
function Status({item}:{item:Item}){
  const last=item.deliveries.at(-1);
  return <div className="space-y-1 text-sm break-words">
    <p className="font-bold">{item.pending?'Delivery pending verification — do not resend':item.hasReply?'Possible reply received — review Gmail':item.otherSent?'Other outgoing message detected — review Gmail':!last?'No confirmed email':item.followUpAvailable?'Follow-up available':'Email sent — awaiting reply check/response'}</p>
    {last&&<p>Last email: {date(last.sentAt)} · {item.deliveries.length} sent</p>}
    <p>Last reply check: {date(item.lastCheckedAt)}</p>
    {item.lastReplyAt?<p>Latest observed incoming email: {date(item.lastReplyAt)}</p>:null}
    {item.nextFollowUpDay&&!item.hasReply&&!item.otherSent&&!item.pending&&<p>Earliest follow-up: {item.nextFollowUpDay} (Atlanta business days)</p>}
    <p className="text-xs text-[#536159]">Email delivery and possible replies are not official agency case or repair confirmations.</p>
  </div>;
}
export function AdminMailDraft({reportId,ready,valid,onSent}:{reportId:string;ready:boolean;valid:boolean;onSent?:()=>void}){
  const api=useMailApi();const [detail,setDetail]=useState<Detail|null>(null);const [busy,setBusy]=useState(false);const [error,setError]=useState('');const [confirmed,setConfirmed]=useState(false);const [notice,setNotice]=useState('');
  const gen=useRef(0);const {user,isAdmin}=useAuth();
  async function load(){const g=++gen.current;setBusy(true);setError('');try{const d=await api<Detail>(path(reportId));if(g===gen.current)setDetail(d);}catch(e){if(g===gen.current){setDetail(null);setError(e instanceof Error?e.message:'Unable to check mail.');}}finally{if(g===gen.current)setBusy(false);}}
  useEffect(()=>{setDetail(null);setConfirmed(false);setNotice('');void load();return()=>{gen.current++;};},[reportId,user,isAdmin]);
  async function send(){if(busy||!confirmed||!ready||!valid||!detail?.configured||detail.item)return;const g=++gen.current;setBusy(true);setError('');setNotice('');setConfirmed(false);try{await api(path(reportId)+'/send',{kind:'initial',confirmed:true});if(g===gen.current){setNotice('Gmail accepted the email. Official case confirmation remains separate.');onSent?.();}}catch(e){if(g===gen.current)setNotice(e instanceof Error?e.message:'Delivery could not be verified.');}finally{if(g===gen.current)await load();}}
  return <div className="border border-[#17231d] rounded-md p-3 space-y-3">
    <h4 className="font-bold">Send through shared PatchUp Gmail</h4>
    {error&&<p role="alert" className="text-red-800 text-sm">{error}</p>}{notice&&<p role="status" className="text-sm">{notice}</p>}
    {detail?.item?<><Status item={detail.item}/><p className="text-sm">Open Sent Reports → Email correspondence to check replies or reconcile a send.</p></>:detail&&!detail.configured?<p className="text-sm">Shared Gmail is disabled or not configured. Manual submission recording remains available.</p>:detail?.configured&&ready&&valid?<><label className="flex items-start gap-2 text-sm"><input type="checkbox" checked={confirmed} disabled={busy} onChange={e=>setConfirmed(e.target.checked)}/>I reviewed the five redacted photos, locations, jurisdiction and email recipient (ATL311).</label><button className={primary} disabled={busy||!confirmed} onClick={()=>void send()}>Send report email to ATL311</button></>:<p className="text-sm">Mark a warning-free draft ready before sending.</p>}
    <button className={btn} disabled={busy} onClick={()=>void load()}>Refresh email status</button>
  </div>;
}
export function AdminMailCorrespondence(){
  const api=useMailApi();const {user,isAdmin}=useAuth();const [queue,setQueue]=useState<Queue|null>(null);const [selected,setSelected]=useState<Item|null>(null);const [replies,setReplies]=useState<Reply[]>([]);const [busy,setBusy]=useState(false);const [error,setError]=useState('');const [notice,setNotice]=useState('');const [confirmed,setConfirmed]=useState(false);const gen=useRef(0);
  async function load(cursor?:string){const g=++gen.current;setBusy(true);setError('');try{const q=await api<Queue>('/api/admin/report-mail'+(cursor?'?cursor='+encodeURIComponent(cursor):''));if(g!==gen.current)return;setQueue(old=>({...q,items:cursor?[...(old?.items||[]),...q.items]:q.items}));}catch(e){if(g===gen.current)setError(e instanceof Error?e.message:'Unable to load correspondence.');}finally{if(g===gen.current)setBusy(false);}}
  useEffect(()=>{setSelected(null);setReplies([]);setConfirmed(false);setNotice('');setQueue(null);void load();return()=>{gen.current++;};},[user,isAdmin]);
  function update(item:Item){setSelected(item);setQueue(q=>q?{...q,items:q.items.map(i=>i.reportId===item.reportId?item:i)}:q);}
  async function check(item:Item){const g=++gen.current;setBusy(true);setSelected(item);setReplies([]);setConfirmed(false);setError('');setNotice('');try{const result=await api<{item:Item;replies:Reply[]}>(path(item.reportId)+'/check',{});if(g===gen.current){update(result.item);setReplies(result.replies);}}catch(e){if(g===gen.current)setError(e instanceof Error?e.message:'Unable to check Gmail.');}finally{if(g===gen.current)setBusy(false);}}
  async function action(item:Item,kind:'followup'|'reconcile'){
    if(busy||kind==='followup'&&(!confirmed||!item.followUpAvailable))return;
    const g=++gen.current;setBusy(true);setConfirmed(false);setError('');setNotice('');setReplies([]);
    try{await api(path(item.reportId)+(kind==='reconcile'?'/reconcile':'/send'),kind==='reconcile'?{}:{kind:'followup',confirmed:true});if(g===gen.current)setNotice(kind==='reconcile'?'Gmail delivery reconciled.':'Escalation email sent.');}catch(e){if(g===gen.current)setNotice(e instanceof Error?e.message:'Delivery could not be verified.');}
    finally{if(g===gen.current){try{const d=await api<Detail>(path(item.reportId));if(g===gen.current&&d.item)update(d.item);}catch{if(g===gen.current){setSelected(null);setError('Refresh the list before any further action.');}}if(g===gen.current)setBusy(false);}}
  }
  return <section className="border-2 border-[#17231d] rounded-md bg-white p-4 space-y-3" aria-label="Email correspondence">
    <h3 className="font-display text-xl font-bold">Email correspondence</h3>
    <p className="text-sm">Private shared Gmail delivery history, replies and administrator-approved escalation. Opening a sent thread checks Gmail for new responses. No background mail sending or polling.</p>
    {queue&&!queue.configured&&<p className="text-sm text-amber-900">Shared Gmail is disabled or not configured.</p>}
    <button className={btn} disabled={busy} onClick={()=>{setSelected(null);setReplies([]);setConfirmed(false);setNotice('');void load();}}>Refresh correspondence list</button>
    {error&&<p role="alert" className="text-sm text-red-800">{error}</p>}{notice&&<p role="status" className="text-sm">{notice}</p>}
    {queue?.items.length===0&&<p className="text-sm">No shared Gmail report emails yet.</p>}
    <div className="grid sm:grid-cols-2 gap-2">{queue?.items.map(item=><article key={item.reportId} className="border rounded-md p-3 space-y-2">
      <h4 className="font-bold break-words">{item.streetName||'Community report'}</h4><Status item={item}/>
      <button className={btn} disabled={busy} onClick={()=>{if(item.configured&&!item.pending&&item.threadId)void check(item);else{setSelected(item);setReplies([]);setError('');setNotice('');setConfirmed(false);}}}>Open email history</button>
    </article>)}</div>
    {queue?.nextCursor&&<button className={btn} disabled={busy} onClick={()=>void load(queue.nextCursor!)}>Load more correspondence</button>}
    {selected&&<div className="border-t pt-3 space-y-3">
      <div className="flex justify-between gap-2"><h4 className="font-bold break-words">{selected.streetName||'Community report'}</h4><button className={btn} disabled={busy} onClick={()=>{setSelected(null);setReplies([]);setConfirmed(false);}}>Close</button></div>
      <Status item={selected}/><p className="text-sm break-words">Shared mailbox: {selected.mailbox}</p>
      {selected.deliveries.map((d,i)=><p className="text-sm" key={i}>{d.kind==='initial'?'Original email':'Escalation email'} · {date(d.sentAt)}</p>)}
      {selected.pending?<button className={primary} disabled={busy||!selected.configured} onClick={()=>void action(selected,'reconcile')}>Reconcile delivery</button>:<>
        <button className={btn} disabled={busy||!selected.configured||!selected.threadId} onClick={()=>void check(selected)}>Check Gmail replies</button>
        {selected.threadId&&<a className="ml-2 underline text-sm" target="_blank" rel="noopener noreferrer" href={'https://mail.google.com/mail/u/?authuser='+encodeURIComponent(selected.mailbox)+'#all/'+encodeURIComponent(selected.threadId)}>Open full thread in shared Gmail</a>}
        {replies.length>0&&<div className="space-y-2"><h5 className="font-bold text-sm">Incoming messages (latest 30)</h5>{replies.map(r=><article className="bg-[#F7F7F8] p-3 text-sm break-words" key={r.id}><p>{date(r.receivedAt)}</p><p>From: {r.from||'Unknown sender'}</p><p className="font-bold">{r.subject}</p><p className="whitespace-pre-wrap">{r.snippet}</p></article>)}<p className="text-xs">Review the full thread in Gmail. Automated acknowledgments, bounces and unexpected senders are not verified agency decisions.</p></div>}
        {selected.followUpAvailable&&<div className="border border-amber-700 bg-amber-50 p-3 space-y-2"><p className="text-sm">No reply has been observed after the waiting period. This sends the original redacted evidence and requests escalation in the same Gmail thread. Gmail is checked again before sending.</p><label className="flex gap-2 text-sm"><input type="checkbox" checked={confirmed} disabled={busy} onChange={e=>setConfirmed(e.target.checked)}/>I reviewed this correspondence, checked the shared inbox for separate replies, and authorize a follow-up.</label><button className={primary} disabled={busy||!confirmed} onClick={()=>void action(selected,'followup')}>Send escalation email</button></div>}
      </>}
    </div>}
  </section>;
}
