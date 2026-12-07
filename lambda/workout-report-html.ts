import { SOURCE_WEIGHT_UNIT } from './workout-schema';
import { streakMessage, type Highlights, type TargetProgress } from './workout-highlights';

/**
 * The HTML body of the import email.
 *
 * Mail clients are a hostile place for HTML: Gmail drops <style> blocks in some
 * views, Outlook renders with Word's engine, and neither runs scripts or loads
 * fonts reliably. So the layout is nested tables with every style inline, widths
 * in pixels or percent, and the system font stack. Progress bars are table cells
 * with a background colour, which every one of them draws.
 *
 * The plain-text part of the same email carries the same content; this is the
 * view, not a second source of figures.
 */

const COLOR = {
  page: '#f3f4f6',
  card: '#ffffff',
  border: '#e5e7eb',
  text: '#111827',
  muted: '#6b7280',
  good: '#16a34a',
  goodSoft: '#dcfce7',
  todo: '#d97706',
  todoSoft: '#fef3c7',
  accent: '#2563eb',
  accentSoft: '#dbeafe',
  track: '#e5e7eb',
} as const;

const FONT = "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";

export const escapeHtml = (s: string): string =>
  s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? '' : 's'}`;
const gain = (n: number): string => `${n >= 1 ? Math.round(n) : n.toFixed(1)} kg`;

/** One white card with an optional small-caps heading. */
function card(body: string, heading?: string): string {
  const head = heading
    ? `<div style="font-size:12px;font-weight:600;letter-spacing:.06em;text-transform:uppercase;color:${COLOR.muted};margin:0 0 12px">${escapeHtml(heading)}</div>`
    : '';
  return `<tr><td style="padding:0 0 16px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${COLOR.card};border:1px solid ${COLOR.border};border-radius:12px">
<tr><td style="padding:20px 22px">${head}${body}</td></tr>
</table></td></tr>`;
}

function bests(h: Highlights): string {
  if (!h.newBests.length) return '';
  const rows = h.newBests
    .map(
      (b) => `<tr>
<td style="padding:6px 0;font-size:16px;font-weight:600;color:${COLOR.text}">${escapeHtml(b.exercise)}<div style="font-size:13px;font-weight:400;color:${COLOR.muted}">est. 1RM ${Math.round(b.e1rmKg)} kg (${Math.round(b.e1rm)} ${SOURCE_WEIGHT_UNIT})</div></td>
<td align="right" style="padding:6px 0;white-space:nowrap"><span style="display:inline-block;background:${COLOR.goodSoft};color:${COLOR.good};font-weight:700;font-size:14px;padding:4px 10px;border-radius:999px">+${gain(b.gainKg)}</span></td>
</tr>`,
    )
    .join('');
  return card(
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0">${rows}</table>`,
    `🏆 New best${h.newBests.length === 1 ? '' : 's'}`,
  );
}

/** A big number with a caption, for the stats row. */
function tile(emoji: string, value: string, label: string, caption: string): string {
  return `<td valign="top" style="padding:16px 14px;background:${COLOR.card};border:1px solid ${COLOR.border};border-radius:12px">
<div style="font-size:13px;color:${COLOR.muted}">${emoji} ${escapeHtml(label)}</div>
<div style="font-size:28px;font-weight:700;color:${COLOR.text};line-height:1.2;margin:4px 0">${escapeHtml(value)}</div>
<div style="font-size:13px;color:${COLOR.muted};line-height:1.4">${escapeHtml(caption)}</div>
</td>`;
}

function stats(h: Highlights): string {
  const tiles: string[] = [];
  const s = h.streak;
  tiles.push(
    tile('🔥', s.state === 'lapsed' ? 'New start' : plural(s.weeks, 'week'), 'Streak', streakMessage(s).replace(/^.*? — /, '')),
  );
  if (h.thisWeek) {
    const w = h.thisWeek;
    tiles.push(
      tile(
        '📈',
        plural(w.sets, 'set'),
        'Last 7 days',
        `${plural(w.sessions, 'session')} · usual week ${w.usualSets} sets${w.sets > w.usualSets ? ' — above usual' : ''}`,
      ),
    );
  }
  if (h.milestone) tiles.push(tile('🎉', `#${h.milestone}`, 'Milestone', 'workouts logged'));

  const gap = '<td width="12" style="font-size:0">&nbsp;</td>';
  return `<tr><td style="padding:0 0 16px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>${tiles.join(gap)}</tr></table>
</td></tr>`;
}

/** Filled to the bottom of the target range; a met target is a full green bar. */
function bar(row: TargetProgress): string {
  const met = row.sets >= row.min;
  const pct = row.min > 0 ? Math.max(0, Math.min(100, Math.round((row.sets / row.min) * 100))) : 100;
  const color = met ? COLOR.good : COLOR.todo;
  const fill = pct > 0 ? `<td width="${pct}%" style="background:${color};height:8px;font-size:0;line-height:0;border-radius:4px">&nbsp;</td>` : '';
  const rest = pct < 100 ? `<td style="height:8px;font-size:0;line-height:0">&nbsp;</td>` : '';
  const range = row.min === row.max ? `${row.min}` : `${row.min}–${row.max}`;
  const status = met
    ? `<span style="color:${COLOR.good};font-weight:600">✓</span>`
    : `<span style="color:${COLOR.todo};font-weight:600">${plural(Math.ceil(row.min - row.sets), 'set')} to go</span>`;
  return `<tr><td style="padding:8px 0">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>
<td style="font-size:14px;font-weight:600;color:${COLOR.text}">${escapeHtml(row.name)}</td>
<td align="right" style="font-size:13px;color:${COLOR.muted};white-space:nowrap">${Math.round(row.sets * 10) / 10} / ${range} &nbsp;${status}</td>
</tr></table>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${COLOR.track};border-radius:4px;margin-top:6px"><tr>${fill}${rest}</tr></table>
</td></tr>`;
}

function targets(h: Highlights): string {
  if (!h.targets || !h.targets.rows.length) return '';
  const t = h.targets;
  const summary = t.toGo.length
    ? `${t.met} of ${t.total} hit — almost there.`
    : `All ${t.total} hit. Great week.`;
  return card(
    `<div style="font-size:15px;color:${COLOR.text};margin:0 0 4px">${escapeHtml(summary)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0">${t.rows.map(bar).join('')}</table>`,
    '🎯 Weekly targets · last 7 days',
  );
}

function nextSession(h: Highlights): string {
  const next = h.nextSession;
  if (!next) return '';
  const label = next.rest ? '😴 Rest day next' : '➡️ Next session';
  const title = next.rest ? 'Let it recover' : next.name;
  const detail = next.rest
    ? `Everything is still recovering. Training anyway? ${next.name}.`
    : next.focus.length
      ? `Focus: ${next.focus.join(', ')}`
      : '';
  return `<tr><td style="padding:0 0 16px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${COLOR.accentSoft};border-radius:12px">
<tr><td style="padding:18px 22px">
<div style="font-size:12px;font-weight:600;letter-spacing:.06em;text-transform:uppercase;color:${COLOR.accent}">${label}</div>
<div style="font-size:20px;font-weight:700;color:${COLOR.text};margin:4px 0 2px">${escapeHtml(title)}</div>
${detail ? `<div style="font-size:14px;color:${COLOR.text}">${escapeHtml(detail)}</div>` : ''}
</td></tr></table></td></tr>`;
}

/**
 * The full ledger, from the plain-text report's lines: "— Heading —" lines
 * become section headings and "Label: value" lines two-column rows, so the two
 * parts of the email can never drift apart.
 */
export function detailsHtml(lines: readonly string[]): string {
  const out: string[] = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    const heading = /^— (.+) —$/.exec(line);
    if (heading) {
      out.push(
        `<tr><td colspan="2" style="padding:16px 0 6px;font-size:13px;font-weight:700;color:${COLOR.text};border-bottom:1px solid ${COLOR.border}">${escapeHtml(heading[1])}</td></tr>`,
      );
      continue;
    }
    const split = line.indexOf(': ');
    const under = /— UNDER$/.test(line);
    const valueColor = under ? COLOR.todo : COLOR.text;
    if (split > 0 && split < 40) {
      out.push(
        `<tr><td valign="top" width="40%" style="padding:4px 12px 4px 0;font-size:13px;color:${COLOR.muted}">${escapeHtml(line.slice(0, split))}</td><td style="padding:4px 0;font-size:13px;color:${valueColor}">${escapeHtml(line.slice(split + 2))}</td></tr>`,
      );
    } else {
      out.push(`<tr><td colspan="2" style="padding:4px 0;font-size:13px;color:${COLOR.muted}">${escapeHtml(line)}</td></tr>`);
    }
  }
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0">${out.join('')}</table>`;
}

/** The page around the cards: centred, 600px wide, the opener as its headline. */
function page(subject: string, inner: string): string {
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"><meta name="supported-color-schemes" content="light"><title>${escapeHtml(subject)}</title></head>
<body style="margin:0;padding:0;background:${COLOR.page};font-family:${FONT};-webkit-text-size-adjust:100%">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${COLOR.page}"><tr><td align="center" style="padding:24px 12px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px">
${inner}
</table></td></tr></table></body></html>`;
}

export interface ReportHtmlInput {
  readonly subject: string;
  /** The AI note or the code-written opener. */
  readonly opener: string;
  readonly highlights: Highlights;
  /** The plain-text report's ledger, below the highlights. */
  readonly details: readonly string[];
}

export function reportHtml({ subject, opener, highlights, details }: ReportHtmlInput): string {
  const header = `<tr><td style="padding:4px 4px 20px">
<div style="font-size:13px;font-weight:600;color:${COLOR.muted};letter-spacing:.04em">WORKOUT IMPORT</div>
<div style="font-size:22px;font-weight:700;line-height:1.35;color:${COLOR.text};margin-top:6px">${escapeHtml(opener)}</div>
</td></tr>`;
  const detailCard = card(detailsHtml(details), 'Details');
  return page(
    subject,
    [header, bests(highlights), stats(highlights), targets(highlights), nextSession(highlights), detailCard].join('\n'),
  );
}

/** A short message (the import-failed replies) in the same frame. */
export function messageHtml(subject: string, lines: readonly string[]): string {
  const body = lines
    .map((l) => `<p style="margin:0 0 8px;font-size:15px;line-height:1.5;color:${COLOR.text}">${escapeHtml(l)}</p>`)
    .join('');
  return page(subject, card(body, subject));
}
