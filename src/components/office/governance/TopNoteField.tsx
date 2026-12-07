import { useEffect, useState } from 'react';
import { listQuickMessages, saveQuickMessages } from '../../../api/office/governance';
import type { OfficeContext } from '../types';
import { Button, inputClass, labelClass, refusalOf } from './ui';

export interface ShownEmail {
  readonly to?: readonly string[];
  readonly subject: string;
  readonly html: string;
}

/**
 * The office's optional message for the top of an e-mail: typed, or picked
 * from the saved quick messages, with "Save as quick message" and, where the
 * screen can build one, a preview of the e-mail exactly as it will go. The
 * message shows as a highlighted block above the usual text; left empty, the
 * e-mail is unchanged. [date] and [invoice no.] are filled in per e-mail.
 */
export function TopNoteField({ ctx, id, value, onChange, preview }: {
  ctx: OfficeContext;
  id: string;
  value: string;
  onChange: (next: string) => void;
  preview?: () => Promise<ShownEmail>;
}) {
  const [saved, setSaved] = useState<string[]>([]);
  const [shown, setShown] = useState<ShownEmail | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    listQuickMessages(ctx.client).then(r => { if (live) setSaved(r.messages); }).catch(() => { /* the box still works without them */ });
    return () => { live = false; };
  }, [ctx]);

  const save = async (): Promise<void> => {
    const text = value.trim();
    if (text === '' || saved.includes(text)) return;
    setBusy('save');
    try {
      const r = await saveQuickMessages(ctx.client, [...saved, text]);
      setSaved(r.messages);
      ctx.toast('Saved as a quick message.', 'info');
    } catch (err) {
      ctx.toast(refusalOf(err), 'error');
    } finally { setBusy(null); }
  };

  const forget = async (): Promise<void> => {
    const text = value.trim();
    if (!saved.includes(text)) return;
    setBusy('save');
    try {
      const r = await saveQuickMessages(ctx.client, saved.filter(m => m !== text));
      setSaved(r.messages);
    } catch (err) {
      ctx.toast(refusalOf(err), 'error');
    } finally { setBusy(null); }
  };

  const show = async (): Promise<void> => {
    if (preview === undefined) return;
    setBusy('preview');
    try { setShown(await preview()); } catch (err) { ctx.toast(refusalOf(err), 'error'); } finally { setBusy(null); }
  };

  return (
    <div className="space-y-2">
      <label htmlFor={id} className={labelClass}>Message to show at the top of this e-mail (optional)</label>
      {saved.length > 0 && (
        <select aria-label="Quick messages" className={inputClass} value=""
          onChange={e => { if (e.target.value !== '') { onChange(e.target.value); setShown(null); } }}>
          <option value="">Pick a quick message…</option>
          {saved.map(m => <option key={m} value={m}>{m.length > 90 ? `${m.slice(0, 90)}…` : m}</option>)}
        </select>
      )}
      <textarea id={id} className={inputClass} rows={3} maxLength={500} value={value}
        onChange={e => { onChange(e.target.value); setShown(null); }}
        placeholder="Left empty, the e-mail goes as usual. [date] and [invoice no.] are filled in for each e-mail." />
      <div className="flex flex-wrap gap-2">
        <Button disabled={busy !== null || value.trim() === '' || saved.includes(value.trim())} onClick={() => { void save(); }}>
          Save as quick message
        </Button>
        {saved.includes(value.trim()) && (
          <Button disabled={busy !== null} onClick={() => { void forget(); }}>Remove from quick messages</Button>
        )}
        {preview !== undefined && (
          <Button disabled={busy !== null} onClick={() => { void show(); }}>{busy === 'preview' ? 'Building…' : 'Preview e-mail'}</Button>
        )}
      </div>
      {shown !== null && (
        <div className="rounded-lg border border-[var(--mv-border)] p-2 space-y-1" data-testid="email-preview">
          {shown.to !== undefined && <p className="text-xs"><strong>To:</strong> {shown.to.length === 0 ? '(no address: in-app only)' : shown.to.join(', ')}</p>}
          <p className="text-xs"><strong>Subject:</strong> {shown.subject}</p>
          <iframe title="E-mail preview" sandbox="" srcDoc={shown.html} className="w-full h-72 bg-white rounded border border-[var(--mv-border)]" />
        </div>
      )}
    </div>
  );
}
