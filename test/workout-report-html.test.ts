import { detailsHtml, escapeHtml, messageHtml, reportHtml } from '../lambda/workout-report-html';
import type { Highlights } from '../lambda/workout-highlights';

const H: Highlights = {
  newSessions: 2,
  newBests: [{ exercise: 'Bench <Press>', e1rmKg: 102.4, e1rm: 225.8, gainKg: 3.1 }],
  milestone: 300,
  streak: { weeks: 9, state: 'at_stake' },
  thisWeek: { sessions: 3, sets: 54, usualSessions: 2.8, usualSets: 49 },
  targets: {
    toGo: [{ name: 'Chest', sets: 2 }],
    met: 1,
    total: 2,
    rows: [
      { name: 'Chest', sets: 6, min: 8, max: 10 },
      { name: 'Hamstrings + Glutes', sets: 12, min: 9, max: 11 },
    ],
  },
  nextSession: { name: 'Upper A', focus: ['Chest'], rest: false },
};

const html = reportHtml({
  subject: 'Workout import · 🏆',
  opener: 'Nice work & keep going.',
  highlights: H,
  details: ['File: export.csv', '', '— Import —', 'Rows imported: 10 sets', 'Chest: 2 sets (target 8-9) — UNDER'],
});

describe('reportHtml', () => {
  it('is a complete document with no scripts, styles blocks or external resources', () => {
    expect(html.startsWith('<!DOCTYPE html>')).toBe(true);
    expect(html).not.toMatch(/<script|<style|<link|src="http/i);
  });

  it('escapes every piece of text it is given', () => {
    expect(html).toContain('Nice work &amp; keep going.');
    expect(html).toContain('Bench &lt;Press&gt;');
    expect(html).not.toContain('<Press>');
  });

  it('shows each highlight: bests, streak, week, milestone, targets and next session', () => {
    expect(html).toContain('+3 kg');
    expect(html).toContain('est. 1RM 102 kg (226 lb)');
    expect(html).toContain('9 weeks');
    expect(html).toContain('one session by Sunday makes it 10.');
    expect(html).toContain('54 sets');
    expect(html).toContain('#300');
    expect(html).toContain('1 of 2 hit');
    expect(html).toContain('Upper A');
  });

  it('draws a target bar filled to the bottom of its range, capped at full', () => {
    // 6 of a minimum 8 is 75%, still to go; 12 of 9 is full and met.
    expect(html).toContain('width="75%"');
    expect(html).toContain('2 sets to go');
    expect(html).toContain('width="100%" style="background:#16a34a');
  });

  it('leaves out the sections it has nothing for', () => {
    const quiet = reportHtml({
      subject: 's',
      opener: 'o',
      highlights: { ...H, newBests: [], milestone: null, targets: null, nextSession: null },
      details: [],
    });
    expect(quiet).not.toContain('New best');
    expect(quiet).not.toContain('Weekly targets');
    expect(quiet).not.toContain('Next session');
    expect(quiet).not.toContain('Milestone');
  });
});

describe('detailsHtml', () => {
  it('turns headings into section rows and "Label: value" into two columns, marking UNDER', () => {
    const out = detailsHtml(['— Import —', 'Rows imported: 10 sets', 'Chest: 2 sets — UNDER', 'A line without a label']);
    expect(out).toContain('>Import</td>');
    expect(out).toContain('>Rows imported</td>');
    expect(out).toContain('>10 sets</td>');
    expect(out).toMatch(/color:#d97706">2 sets — UNDER/);
    expect(out).toContain('A line without a label');
  });
});

describe('messageHtml', () => {
  it('wraps a failure message in the same frame, escaped', () => {
    const out = messageHtml('Workout import failed: no CSV found', ['No <CSV> here.']);
    expect(out).toContain('No &lt;CSV&gt; here.');
    expect(escapeHtml('"a"')).toBe('&quot;a&quot;');
  });
});
