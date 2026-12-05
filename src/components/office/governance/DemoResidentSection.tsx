import { useState } from 'react';
import { getDemoResident, makeDemoResident, switchOffDemoResident } from '../../../api/office/governance';
import type { OfficeContext } from '../types';
import { Badge, Button, Card, LoadState, inputClass, labelClass, useLoad, useWrite } from './ui';

/**
 * The demo resident for the payment gateway's reviewers: one button makes
 * flat DEMO-1 with a login for an e-mail the office controls and a bill of
 * INR 100. It stays out of the accounts (see server/src/demoResident.ts).
 */
export function DemoResidentSection({ ctx }: { ctx: OfficeContext }) {
  const state = useLoad(() => getDemoResident(ctx.client), [ctx]);
  const { busy, run } = useWrite(ctx, state.refresh);
  const [email, setEmail] = useState('');
  const s = state.data ?? undefined;
  const on = s !== undefined && s.exists && s.active;

  return (
    <Card title="Demo resident (for ICICI)">
      <p className="text-xs text-[var(--mv-muted)] leading-relaxed">
        Makes flat <strong>DEMO-1</strong>, owner "Demo Resident", with a bill of INR 100, so the bank can see what a
        resident sees. It is kept out of the accounts: nothing goes to the books, GST, dues or reports, it never gets a
        tax invoice, monthly billing skips it, and no payment can be recorded against it. Use a new e-mail made only for
        the demo: the sign-in code is sent there.
      </p>
      <LoadState loaded={state} empty="" isEmpty={false} />
      {on && (
        <div className="text-sm space-y-1">
          <p><Badge tone="ok">On</Badge> Sign-in e-mail: <strong className="break-all">{s.email}</strong></p>
          <p>Bill {s.proformaNo ?? '-'} · INR 100 · {s.billState ?? '-'}</p>
          <p className="text-xs text-[var(--mv-muted)]">
            To show the bank: open the portal, enter this e-mail, and give them the code that arrives in that inbox.
          </p>
          <Button disabled={busy !== null} onClick={() => {
            if (!window.confirm('Switch the demo resident off? The bill is cancelled and the login stops working.')) return;
            void run('off', () => switchOffDemoResident(ctx.client), () => 'The demo resident is switched off.');
          }}>{busy === 'off' ? 'Switching off…' : 'Switch the demo off'}</Button>
        </div>
      )}
      {s !== undefined && !on && (
        <form className="flex flex-wrap items-end gap-2" onSubmit={e => {
          e.preventDefault();
          void run('make', () => makeDemoResident(ctx.client, email.trim()), () => 'Demo resident ready. Sign in with that e-mail to check.');
        }}>
          <div className="flex-1 min-w-[14rem]">
            <label htmlFor="gov-demo-email" className={labelClass}>Demo e-mail (only yours)</label>
            <input id="gov-demo-email" type="email" required className={inputClass} value={email}
              onChange={e => setEmail(e.target.value)} placeholder="new.demo.address@gmail.com" />
          </div>
          <Button tone="primary" type="submit" disabled={busy !== null || email.trim() === ''}>
            {busy === 'make' ? 'Making…' : 'Make the demo resident'}
          </Button>
        </form>
      )}
    </Card>
  );
}
