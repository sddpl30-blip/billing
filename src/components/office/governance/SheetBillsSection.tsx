import { useState } from 'react';
import { formatRupees } from '../../../accounting/money';
import type { OfficeContext } from '../types';
import { Button, Card, inputClass, labelClass, refusalOf, todayInIndia } from './ui';

interface SheetLine {
  readonly line: number;
  readonly flatNo: string;
  readonly period: string | null;
  readonly source: 'amount' | 'sqft' | null;
  readonly maintenancePaise: number | null;
  readonly areaSqft: number | null;
  readonly gstPaise: number | null;
  readonly roundOffPaise: number | null;
  readonly totalPaise: number | null;
  readonly usualTotalPaise: number | null;
  readonly problems: readonly string[];
}

interface SheetResult {
  readonly checked: number;
  readonly problems: number;
  readonly totalPaise: number;
  readonly lines: readonly SheetLine[];
  readonly runs: ReadonlyArray<{ period: string; issued: number; skipped: ReadonlyArray<{ flatNo: string; why: string }> }> | null;
  readonly note: string;
}

const TEMPLATE =
  'flat_no,month,amount,sqft\r\n' +
  '10EA,Nov 2026,,2368\r\n' +
  '27WC,Nov 2026,10656,\r\n' +
  '10EA,Dec 2026,,2368\r\n';

const money = (p: number | null): string => (p === null ? '—' : formatRupees(p, { paise: true }));

/**
 * Bills from a sheet: flat, month, and either the maintenance before GST or
 * the area in sq ft. Checked line by line first (what each flat will be
 * billed, and how it differs from the usual figure); raised as drafts for the
 * treasurer only when every line is right. Several months in one file.
 */
export function SheetBillsSection({ ctx }: { ctx: OfficeContext }) {
  const [csv, setCsv] = useState<string | null>(null);
  const [fileName, setFileName] = useState('');
  const [issuedOn, setIssuedOn] = useState(todayInIndia());
  const [result, setResult] = useState<SheetResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  const send = async (text: string, confirm: boolean): Promise<void> => {
    setBusy(true); setProblem(null);
    try {
      const r = await ctx.client.post<SheetResult>('/api/billing/cam-upload', { csv: text, confirm, issuedOn });
      setResult(r);
      if (confirm) { ctx.toast(r.note, 'info'); await ctx.reload(); }
    } catch (err) {
      setProblem(refusalOf(err));
    } finally { setBusy(false); }
  };

  const pick = async (file: File | null): Promise<void> => {
    setResult(null); setProblem(null);
    if (file === null) { setCsv(null); setFileName(''); return; }
    if (/\.xlsx?$/i.test(file.name)) {
      setProblem('Save the sheet from Excel as "CSV UTF-8 (Comma delimited)" and choose that file.');
      return;
    }
    const text = await file.text();
    setCsv(text); setFileName(file.name);
    await send(text, false);
  };

  const downloadTemplate = (): void => {
    const url = URL.createObjectURL(new Blob([TEMPLATE], { type: 'text/csv' }));
    const a = document.createElement('a');
    a.href = url; a.download = 'bills-template.csv'; a.click();
    URL.revokeObjectURL(url);
  };

  const ready = result !== null && result.runs === null && result.problems === 0 && result.checked > 0;
  const periods = result === null ? [] : [...new Set(result.lines.map(l => l.period).filter((p): p is string => p !== null))];

  return (
    <Card title="Bills from a sheet" actions={<Button onClick={downloadTemplate}>Download template</Button>}>
      <div className="text-xs text-[var(--mv-muted)] leading-relaxed space-y-1" data-testid="howto-sheet">
        <p><strong>How to:</strong> one line per flat and month: <code>flat_no</code>, <code>month</code> (e.g. Nov 2026), and either <code>amount</code> (maintenance before GST, in rupees) or <code>sqft</code> (billed at that month's approved rate). Several months can be in one file.</p>
        <p>From Excel: File → Save As → <em>CSV UTF-8</em>. The file is checked first and nothing is raised until every line is right. Bills are raised as drafts in your name; the <strong>Treasurer</strong> approves them, then they are e-mailed. GST, sinking fund and round off are applied as on every bill.</p>
      </div>
      <div className="grid sm:grid-cols-2 gap-2">
        <div>
          <label htmlFor="sheet-bill-date" className={labelClass}>Bill date (invoice date; the due date follows from it)</label>
          <input id="sheet-bill-date" type="date" className={inputClass} value={issuedOn} onChange={e => { setIssuedOn(e.target.value); }} />
        </div>
        <div>
          <label htmlFor="sheet-bill-file" className={labelClass}>Sheet (CSV)</label>
          <input id="sheet-bill-file" type="file" accept=".csv,text/csv,.xls,.xlsx" className="block w-full text-xs"
            onChange={e => { void pick(e.target.files?.[0] ?? null); }} />
        </div>
      </div>
      {busy && <p className="text-xs text-[var(--mv-muted)]">Working…</p>}
      {problem !== null && <p role="alert" className="text-xs text-red-700 bg-red-50 border border-red-200 rounded-lg px-2 py-1.5">{problem}</p>}
      {result !== null && (
        <div className="space-y-2">
          <p className={`text-xs font-semibold ${result.problems > 0 ? 'text-red-700' : 'text-[var(--mv-ink)]'}`}>
            {fileName}: {result.checked} line(s) for {periods.join(', ') || '—'}, {money(result.totalPaise)} in all. {result.note}
          </p>
          <div className="max-h-80 overflow-auto rounded-lg border border-[var(--mv-border)]">
            <table className="w-full text-[11px]">
              <thead className="bg-[var(--mv-page)] text-[var(--mv-muted)] text-[10px] uppercase">
                <tr>
                  <th className="p-1.5 text-left">Line</th><th className="p-1.5 text-left">Flat</th><th className="p-1.5 text-left">Month</th>
                  <th className="p-1.5 text-right">Charges</th><th className="p-1.5 text-right">GST</th><th className="p-1.5 text-right">Round off</th>
                  <th className="p-1.5 text-right">Total</th><th className="p-1.5 text-right">Usual</th><th className="p-1.5 text-right">Difference</th><th className="p-1.5 text-left">Check</th>
                </tr>
              </thead>
              <tbody>
                {result.lines.map(l => {
                  const diff = l.totalPaise !== null && l.usualTotalPaise !== null ? l.totalPaise - l.usualTotalPaise : null;
                  return (
                    <tr key={l.line} className={`border-t border-[var(--mv-border)] ${l.problems.length > 0 ? 'bg-red-50' : diff !== null && diff !== 0 ? 'bg-amber-50' : ''}`}>
                      <td className="p-1.5">{l.line}</td>
                      <td className="p-1.5 font-semibold whitespace-nowrap">{l.flatNo}</td>
                      <td className="p-1.5 whitespace-nowrap">{l.period ?? '—'}</td>
                      <td className="p-1.5 text-right font-mono whitespace-nowrap">{money(l.maintenancePaise)}{l.source === 'sqft' && l.areaSqft !== null ? <span className="block text-[var(--mv-muted)]">{l.areaSqft} sq ft</span> : null}</td>
                      <td className="p-1.5 text-right font-mono">{money(l.gstPaise)}</td>
                      <td className="p-1.5 text-right font-mono">{l.roundOffPaise ? money(l.roundOffPaise) : '—'}</td>
                      <td className="p-1.5 text-right font-mono font-semibold whitespace-nowrap">{money(l.totalPaise)}</td>
                      <td className="p-1.5 text-right font-mono whitespace-nowrap">{money(l.usualTotalPaise)}</td>
                      <td className={`p-1.5 text-right font-mono whitespace-nowrap ${diff !== null && diff !== 0 ? 'text-amber-800 font-semibold' : ''}`}>{diff === null ? '—' : diff === 0 ? 'same' : `${diff > 0 ? '+' : ''}${money(diff)}`}</td>
                      <td className="p-1.5">{l.problems.length > 0 ? <span className="text-red-700">{l.problems.join('; ')}</span> : result.runs !== null ? <span className="text-green-800 font-semibold">raised</span> : 'ready'}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          {result.runs !== null && result.runs.some(r => r.skipped.length > 0) && (
            <p className="text-xs text-amber-900">Not raised: {result.runs.flatMap(r => r.skipped.map(s => `${s.flatNo} ${r.period} (${s.why})`)).join('; ')}</p>
          )}
          {ready && csv !== null && (
            <Button tone="primary" disabled={busy} onClick={() => {
              if (!window.confirm(`Raise ${result.checked} draft bill(s) for ${periods.join(', ')} (${money(result.totalPaise)}), dated ${issuedOn}? The Treasurer approves them next.`)) return;
              void send(csv, true);
            }}>Raise {result.checked} draft bill(s) for approval</Button>
          )}
          {result.problems > 0 && <p className="text-xs text-[var(--mv-muted)]">Fix the red lines in the sheet and choose it again. Amber lines differ from the usual bill: check them.</p>}
        </div>
      )}
    </Card>
  );
}
