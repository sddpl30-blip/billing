import { useState } from 'react';
import { formatRupees } from '../../../accounting/money';
import type { OfficeContext } from '../types';
import { Button, Card, inputClass, labelClass, refusalOf } from './ui';

interface Line { line: number; flatNo: string; sheetPaise: number | null; booksPaise: number | null; differencePaise: number | null; problems: string[] }
interface Result { asAt: string; lines: Line[]; missing: Array<{ flatNo: string; booksPaise: number }>; differ: number; note: string }

const money = (p: number | null): string => (p === null ? '—' : formatRupees(p, { paise: true }));

/**
 * The committee's sheet of dues (such as "Upto Sept 2026") against the books
 * as at a date, flat by flat, with the differences highlighted. Reads only:
 * a difference is fixed in Opening balances or Receipts, never here.
 */
export function ArrearsCheckSection({ ctx }: { ctx: OfficeContext }) {
  const [asAt, setAsAt] = useState('2026-09-30');
  const [csv, setCsv] = useState<string | null>(null);
  const [result, setResult] = useState<Result | null>(null);
  const [onlyDiff, setOnlyDiff] = useState(true);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  const check = async (text: string, date: string): Promise<void> => {
    setBusy(true); setProblem(null);
    try { setResult(await ctx.client.post<Result>('/api/reports/arrears-check', { csv: text, asAt: date })); }
    catch (err) { setProblem(refusalOf(err)); }
    finally { setBusy(false); }
  };

  const download = (): void => {
    if (result === null) return;
    const rows = [['flat_no', 'sheet', 'books', 'difference', 'note'],
      ...result.lines.map(l => [l.flatNo, money(l.sheetPaise), money(l.booksPaise), money(l.differencePaise), l.problems.join('; ')]),
      ...result.missing.map(m => [m.flatNo, '', money(m.booksPaise), money(m.booksPaise), 'not on the sheet'])];
    const text = rows.map(r => r.map(c => `"${String(c).replace(/"/g, '""')}"`).join(',')).join('\r\n');
    const url = URL.createObjectURL(new Blob([text], { type: 'text/csv' }));
    const a = document.createElement('a'); a.href = url; a.download = `arrears-check-${result.asAt}.csv`; a.click(); URL.revokeObjectURL(url);
  };

  const shown = (result?.lines ?? []).filter(l => !onlyDiff || l.problems.length > 0 || (l.differencePaise ?? 0) !== 0);

  return (
    <Card title="Arrears check" actions={result !== null ? <Button onClick={download}>Download CSV</Button> : undefined}>
      <p className="text-xs text-[var(--mv-muted)] leading-relaxed" data-testid="howto-arrears">
        <strong>How to:</strong> a CSV with <code>flat_no</code> and the amount each flat owed (e.g. your "Upto Sept 2026" column; an advance as a minus).
        It is set against the books as at the date below: what the flat owes less any advance. Nothing is changed. Fix a difference in
        Opening balances or Receipts & advances.
      </p>
      <div className="grid sm:grid-cols-2 gap-2">
        <div>
          <label htmlFor="arrears-asat" className={labelClass}>Books as at</label>
          <input id="arrears-asat" type="date" className={inputClass} value={asAt}
            onChange={e => { setAsAt(e.target.value); if (csv !== null) void check(csv, e.target.value); }} />
        </div>
        <div>
          <label htmlFor="arrears-file" className={labelClass}>Sheet (CSV)</label>
          <input id="arrears-file" type="file" accept=".csv,text/csv" className="block w-full text-xs"
            onChange={e => { const f = e.target.files?.[0]; if (f) void f.text().then(t => { setCsv(t); void check(t, asAt); }); }} />
        </div>
      </div>
      {busy && <p className="text-xs text-[var(--mv-muted)]">Checking…</p>}
      {problem !== null && <p role="alert" className="text-xs text-red-700">{problem}</p>}
      {result !== null && (
        <div className="space-y-2">
          <p className="text-xs font-semibold">{result.note}</p>
          <label className="flex items-center gap-2 text-xs"><input type="checkbox" checked={onlyDiff} onChange={e => setOnlyDiff(e.target.checked)} /> Only the flats that differ</label>
          <div className="max-h-96 overflow-auto rounded-lg border border-[var(--mv-border)]">
            <table className="w-full text-[11px]">
              <thead className="bg-[var(--mv-page)] text-[var(--mv-muted)] text-[10px] uppercase">
                <tr><th className="p-1.5 text-left">Flat</th><th className="p-1.5 text-right">Sheet</th><th className="p-1.5 text-right">Books</th><th className="p-1.5 text-right">Difference</th><th className="p-1.5 text-left">Note</th></tr>
              </thead>
              <tbody>
                {shown.map(l => (
                  <tr key={l.line} className={`border-t border-[var(--mv-border)] ${l.problems.length > 0 ? 'bg-red-50' : (l.differencePaise ?? 0) !== 0 ? 'bg-amber-50' : ''}`}>
                    <td className="p-1.5 font-semibold">{l.flatNo}</td>
                    <td className="p-1.5 text-right font-mono">{money(l.sheetPaise)}</td>
                    <td className="p-1.5 text-right font-mono">{money(l.booksPaise)}</td>
                    <td className="p-1.5 text-right font-mono font-semibold">{l.differencePaise === 0 ? 'matches' : money(l.differencePaise)}</td>
                    <td className="p-1.5 text-red-700">{l.problems.join('; ')}</td>
                  </tr>
                ))}
                {result.missing.map(m => (
                  <tr key={`m-${m.flatNo}`} className="border-t border-[var(--mv-border)] bg-amber-50">
                    <td className="p-1.5 font-semibold">{m.flatNo}</td><td className="p-1.5 text-right">—</td>
                    <td className="p-1.5 text-right font-mono">{money(m.booksPaise)}</td><td className="p-1.5 text-right font-mono font-semibold">{money(m.booksPaise)}</td>
                    <td className="p-1.5 text-amber-900">owes in the books, not on the sheet</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </Card>
  );
}
