/**
 * The office's own message at the top of an e-mail, and the e-mail around it.
 *
 * Any e-mail the portal sends (bills, tax invoices, notices) can carry a short
 * message from the office above the usual text, for example "please ignore the
 * earlier e-mail". In the HTML version it is a highlighted block; in the plain
 * text version it is set off by a line. Saved "quick messages" spare retyping;
 * [date] and [invoice no.] in one are filled in for each e-mail.
 */

export const DEFAULT_QUICK_MESSAGES: readonly string[] = [
  'Please ignore the previous e-mail sent on [date] for [invoice no.]; it had a wrong address. Kindly use this corrected invoice. / ' +
  'कृपया [date] को भेजा गया पिछला ई-मेल अनदेखा करें; उसमें पता गलत था। कृपया यह सही चालान देखें।',
];

/** One paragraph (line breaks kept), at most 500 characters. */
export function topNoteText(note: string | null | undefined): string {
  return (note ?? '').replace(/[ \t]+/g, ' ').replace(/\s*\n\s*/g, '\n').trim().slice(0, 500);
}

/** Fills [date] and [invoice no.] where the e-mail knows them; leaves them as typed otherwise. */
export function fillPlaceholders(note: string, values: { date?: string | null; invoiceNo?: string | null }): string {
  let out = note;
  if (values.date) out = out.replace(/\[date\]/gi, values.date);
  if (values.invoiceNo) out = out.replace(/\[invoice\s*no\.?\]/gi, values.invoiceNo);
  return out;
}

/**
 * The message as it goes out: placeholders filled where known, and where not,
 * the phrase around them dropped, so no e-mail ever shows "[date]".
 */
export function finalNote(note: string | null | undefined, values: { date?: string | null; invoiceNo?: string | null } = {}): string {
  let out = fillPlaceholders(topNoteText(note), values);
  out = out
    .replace(/\s+on\s+\[date\]/gi, '')
    .replace(/\[date\]\s*को\s*/g, '')
    .replace(/\s+for\s+\[invoice\s*no\.?\]/gi, '')
    .replace(/\[invoice\s*no\.?\]\s*(के लिए\s*)?/g, '')
    .replace(/\[date\]/gi, '')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/ +([;,.।])/g, '$1');
  return out.trim();
}

/** The plain text: the message, a line, then the usual body. */
export function composeText(topNote: string, body: string): string {
  return topNote === '' ? body : `${topNote}\n${'-'.repeat(40)}\n\n${body}`;
}

const escapeHtml = (text: string): string =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** The HTML: the highlighted message, an optional "Pay online" button, then the body's paragraphs. */
export function composeHtml(body: string, options: { topNote?: string; payLink?: string | null } = {}): string {
  const top = options.topNote ?? '';
  const block = top === '' ? '' :
    '<div style="margin:0 0 18px;padding:12px 14px;background:#fff7d6;border:1px solid #e8c547;border-left:5px solid #d4a017;' +
    `border-radius:8px;font-weight:bold;color:#4a3a00">${escapeHtml(top).replace(/\n/g, '<br>')}</div>`;
  const button = options.payLink ? (
    `<p style="margin:0 0 18px"><a href="${escapeHtml(options.payLink)}" style="display:inline-block;background:#0b3d2e;color:#ffffff;` +
    'text-decoration:none;font-weight:bold;padding:14px 28px;border-radius:10px;font-size:16px">Pay online</a></p>') : '';
  const paragraphs = escapeHtml(body).split(/\n{2,}/).map(p => `<p style="margin:0 0 12px">${p.replace(/\n/g, '<br>')}</p>`).join('');
  return '<div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.5;color:#1f2a24;max-width:560px">' +
    block + button + paragraphs + '</div>';
}

/** 2026-12-05 as 05.12.2026. */
export const dottedDate = (iso: string): string => `${iso.slice(8, 10)}.${iso.slice(5, 7)}.${iso.slice(0, 4)}`;
