import { useState } from 'react';
import type { User } from 'firebase/auth';
import { readApiJson } from '../lib/apiResponse';

const button = 'min-h-11 rounded-full px-5 py-2 text-sm font-semibold transition focus-visible:ring-2 focus-visible:ring-[#17231d] disabled:opacity-60';

/** The same deletion control is available in Settings and before renewed consent. */
export function AccountDeletionControl({ user, signOut, disabled = false, onBusyChange }: {
  user: User;
  signOut: () => Promise<void>;
  disabled?: boolean;
  onBusyChange?: (busy: boolean) => void;
}) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [deleted, setDeleted] = useState(false);
  if (deleted) return <p role="status" className="text-sm">Account deleted. If you are still signed in, reload PatchUp.</p>;
  if (!open) return <button type="button" disabled={disabled} onClick={() => setOpen(true)} className={`${button} text-red-800`}>Delete account &amp; personal data</button>;
  return <form className="space-y-3" onSubmit={async e => {
    e.preventDefault();
    if (busy || disabled || text !== 'DELETE') return;
    setBusy(true); onBusyChange?.(true); setError('');
    try {
      const token = await user.getIdToken();
      const response = await fetch('/api/account', {
        method: 'DELETE', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ confirmText: text }),
      });
      const result = await readApiJson<{ ok: boolean; authDeleted: boolean }>(response);
      if (result.ok !== true || result.authDeleted !== true) throw new Error('Account deletion is incomplete. Retry deletion.');
      setDeleted(true);
      await signOut();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Account deletion could not be completed. Please retry.');
    } finally { setBusy(false); onBusyChange?.(false); }
  }}>
    <p className="text-sm text-red-800">This permanently removes your account, profile and personal records. Approved, privacy-processed pothole evidence and verified road locations may remain without your account attribution. Required security and administrator audit records may also be retained.</p>
    <label className="block space-y-2 text-sm"><span>Type DELETE to confirm</span><input autoComplete="off" value={text} disabled={busy} onChange={e => setText(e.target.value)} className="min-h-11 w-full rounded-xl border border-[#c8c5b9] bg-[#fffdf7] px-3 py-2" /></label>
    {error && <p role="alert" className="text-sm text-red-800">{error}</p>}
    <div className="flex flex-wrap gap-2">
      <button type="submit" disabled={text !== 'DELETE' || busy || disabled} className={`${button} bg-red-800 text-white`}>{busy ? 'Deleting…' : 'Permanently delete account'}</button>
      <button type="button" disabled={busy} className={button} onClick={() => { setOpen(false); setText(''); setError(''); }}>Cancel</button>
    </div>
  </form>;
}
