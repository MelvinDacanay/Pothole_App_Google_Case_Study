import { useEffect, useRef, useState, type ReactNode, type FormEvent } from 'react';
import type { User } from 'firebase/auth';
import { readApiJson } from '../lib/apiResponse';
import { CONSENT_VERSION } from '../lib/accountConsentPolicy';
import { AccountDeletionControl } from './AccountDeletionControl';

type Status = 'loading' | 'required' | 'accepted' | 'error';
type Policy = 'terms' | 'privacy';
export function AccountConsentGate({ user, signOut, children }: { user: User; signOut: () => Promise<void>; children: ReactNode }) {
  const [status, setStatus] = useState<Status>('loading');
  const [age, setAge] = useState(false);
  const [terms, setTerms] = useState(false);
  const [attempted, setAttempted] = useState(false);
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  const [policy, setPolicy] = useState<Policy | null>(null);
  const ageRef = useRef<HTMLInputElement>(null);
  const termsRef = useRef<HTMLInputElement>(null);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const policyRef = useRef<HTMLDialogElement>(null);
  const active = useRef(true);
  useEffect(() => { active.current = true; return () => { active.current = false; }; }, []);
  useEffect(() => {
    const controller = new AbortController();
    setStatus('loading'); setError(''); setAge(false); setTerms(false); setAttempted(false);
    (async () => {
      try {
        const token = await user.getIdToken();
        const response = await fetch('/api/auth/consent', { headers: { Authorization: `Bearer ${token}` }, signal: controller.signal, cache: 'no-store' });
        const data = await readApiJson<{ accepted: boolean; version: string }>(response);
        if (controller.signal.aborted) return;
        if (data.version !== CONSENT_VERSION || typeof data.accepted !== 'boolean') throw new Error('Consent version mismatch. Reload the app and try again.');
        setStatus(data.accepted ? 'accepted' : 'required');
      } catch (err) {
        if (!controller.signal.aborted) { setError(err instanceof Error ? err.message : 'Unable to load confirmations.'); setStatus('error'); }
      }
    })();
    return () => controller.abort();
  }, [user, retry]);
  useEffect(() => {
    const dialog = dialogRef.current;
    if (status === 'required' && dialog && !dialog.open) dialog.showModal();
    return () => { if (dialog?.open) dialog.close(); };
  }, [status]);
  useEffect(() => {
    const dialog = policyRef.current;
    if (policy && dialog && !dialog.open) dialog.showModal();
    return () => { if (dialog?.open) dialog.close(); };
  }, [policy]);
  async function submit(e: FormEvent) {
    e.preventDefault(); setAttempted(true); setError('');
    if (!age || !terms) { (!age ? ageRef : termsRef).current?.focus(); return; }
    if (saving || deleting) return;
    setSaving(true);
    try {
      const token = await user.getIdToken();
      const response = await fetch('/api/auth/consent', { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ ageConfirmed: age, termsAccepted: terms, version: CONSENT_VERSION }) });
      const data = await readApiJson<{ accepted: boolean; version: string }>(response);
      if (data.accepted !== true || data.version !== CONSENT_VERSION) throw new Error('Your confirmations were not saved. Please retry.');
      if (active.current) setStatus('accepted');
    } catch (err) { if (active.current) setError(err instanceof Error ? err.message : 'Unable to save confirmations.'); }
    finally { if (active.current) setSaving(false); }
  }
  const leave = async () => { try { await signOut(); } catch { setError('Unable to sign out. Please try again.'); } };
  if (status === 'accepted') return <>{children}</>;
  const rowClass = (checked: boolean) => `flex items-start gap-3 rounded-xl border p-3 text-sm leading-relaxed ${attempted && !checked ? 'border-red-600 text-red-700 bg-red-50' : 'border-[#b6ac98]'}`;
  const checkboxClass = 'mt-1 h-5 w-5 shrink-0 accent-[#17231D]';
  return <div className="min-h-dvh flex items-center justify-center bg-[#F4F0E5] p-4">
    {status === 'loading' && <div role="status" className="text-[#17231D] text-sm">Checking your account…</div>}
    {status === 'error' && <section className="max-w-md rounded-2xl border border-[#b6ac98] bg-[#fffaf0] p-6 space-y-4"><h1 className="font-display text-xl">Unable to check your account</h1><p role="alert">{error}</p><button type="button" disabled={deleting} className="min-h-11 px-4 rounded-xl bg-[#17231D] text-white" onClick={() => setRetry(n => n + 1)}>Try again</button><button type="button" disabled={deleting} className="min-h-11 px-4 underline" onClick={() => void leave()}>Sign out</button><AccountDeletionControl user={user} signOut={signOut} onBusyChange={setDeleting} /></section>}
    {status === 'required' && <>
      <dialog ref={dialogRef} aria-labelledby="consent-title" onCancel={e => e.preventDefault()} className="fixed inset-0 m-auto w-[calc(100%-2rem)] max-w-lg max-h-[90dvh] overflow-y-auto rounded-2xl border-2 border-[#17231D] bg-[#fffaf0] p-6 sm:p-8 text-[#17231D] shadow-xl backdrop:bg-[#17231D]/65">
        <form onSubmit={submit} className="space-y-5">
          <img src="/patchup-logo.png" alt="PatchUp" className="w-20 h-auto" />
          <div><p className="text-xs font-bold tracking-widest uppercase">Before you get started</p><h1 id="consent-title" className="font-display text-2xl mt-2">Welcome to PatchUp</h1><p className="text-sm mt-2">Please read the linked policies and confirm both statements to access the app.</p><p className="text-sm mt-2">PatchUp uses photo GPS, one-time device location when needed, independent road data and privacy-processed photographs to verify potholes. Approved evidence and confirmed road locations may be public and included in ATL311 reports without your account attribution. See the policies for photo processing, location permissions and retention.</p></div>
          <label className={`${rowClass(age)} cursor-pointer`}>
            <input ref={ageRef} type="checkbox" checked={age} onChange={e => setAge(e.target.checked)} disabled={saving || deleting} aria-invalid={attempted && !age} className={checkboxClass} />
            <span>I confirm that I am at least 18 years old.</span>
          </label>
          <div className={rowClass(terms)}>
            <input id="account-consent-terms" ref={termsRef} type="checkbox" checked={terms} onChange={e => setTerms(e.target.checked)} disabled={saving || deleting} aria-invalid={attempted && !terms} aria-label="I agree to the Terms of Service and Privacy Notice." className={checkboxClass} />
            <span><label htmlFor="account-consent-terms" className="cursor-pointer">I agree to the </label><button type="button" onClick={() => setPolicy('terms')} className="underline font-semibold">Terms of Service</button>{' and '}<button type="button" onClick={() => setPolicy('privacy')} className="underline font-semibold">Privacy Notice</button>.</span>
          </div>
          {attempted && (!age || !terms) && <p role="alert" className="text-sm font-semibold text-red-700">Please select both checkboxes to continue.</p>}
          {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
          <button type="submit" disabled={saving || deleting} className="w-full min-h-11 rounded-xl bg-[#17231D] text-white font-bold px-4 py-3 disabled:opacity-60">{saving ? 'Saving…' : 'Continue to PatchUp'}</button>
          <button type="button" disabled={saving || deleting} onClick={() => void leave()} className="w-full min-h-11 text-sm underline">Sign out</button>
        </form>
        <div className="mt-3 border-t border-[#b6ac98] pt-3 text-center"><AccountDeletionControl user={user} signOut={signOut} disabled={saving} onBusyChange={setDeleting} /></div>
      </dialog>
      <dialog ref={policyRef} aria-labelledby="policy-title" onCancel={e => { e.preventDefault(); setPolicy(null); }} className="fixed inset-0 m-auto w-[calc(100%-1rem)] max-w-2xl rounded-2xl border-2 border-[#17231D] bg-[#fffaf0] p-4 text-[#17231D] shadow-xl backdrop:bg-[#17231D]/65">
        {policy && <><div className="flex items-center justify-between gap-3 mb-3"><h2 id="policy-title" className="font-display text-xl">{policy === 'terms' ? 'Terms of Service' : 'Privacy Notice'}</h2><button type="button" autoFocus onClick={() => setPolicy(null)} className="min-h-11 rounded-xl border border-[#17231D] px-4">Close</button></div><iframe title={policy === 'terms' ? 'PatchUp Terms of Service' : 'PatchUp Privacy Notice'} src={policy === 'terms' ? '/terms.html' : '/privacy.html'} className="w-full h-[65dvh] border rounded-xl bg-white" /></>}
      </dialog>
    </>}
  </div>;
}
