import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Day, Lift, SetRow } from './api.ts';
import { buildItems, carriedDetail, currentItem, defaultLiftOrder, effectiveStart, entryFor, holdSecs, plannedWeight, rmOp, roundOp, setOp, timing, timingWarning, tonnage, type Session } from './session.ts';

const row = (index: number, kind: SetRow['kind'], weight: number, reps: string, extra: Partial<SetRow> = {}): SetRow => ({
  index, kind, cell: '', pct: null, weight, sets: kind === 'supplemental' ? 5 : 1, reps, note: null, ...extra,
});

const lift = (key: 'squat' | 'bench', done = false): Lift => ({
  name: key, key,
  sets: [
    row(0, 'warmup', 20, '5', { done }), row(1, 'warmup', 40, '5', { done }), row(2, 'warmup', 60, '5', { done }),
    row(3, 'main', 75, '5', { pct: 0.75, done }), row(4, 'main', 85, '3', { pct: 0.85, done }),
    row(5, 'amrap', 95, '1+', { pct: 0.95, actual: done ? 8 : null }),
    row(6, 'supplemental', 75, '5', { pct: 0.75, done: [done, done, done, done, done] }),
  ],
});

const day = (firstDone = false): Day => ({
  day: 1, lifts: [lift('squat', firstDone), lift('bench')],
  assistance: [{ index: 0, name: 'dips', weight: null, sets: 5, reps: 8 }],
  rounds: [false, false, false, false, false], assistanceNote: null,
});

const session = (): Session => ({ cycle: 'cycle15', week: 3, day: 1, date: '2026-09-28', startedAt: '', entries: {} });

test('items: 11 per lift (5x5 split into sets) plus assistance rounds', () => {
  const items = buildItems(day());
  assert.equal(items.length, 11 + 11 + 5);
  assert.equal(items[6].id, 'L1:6.0');
  assert.equal(items[22].id, 'A:0');
});

test('current item skips what the sheet already has', () => {
  const d = day(true);
  assert.equal(currentItem(buildItems(d), session(), d)?.id, 'L2:0');
});

test('undo in the session overrides a stale done from the sheet', () => {
  const d = day(true);
  const s = session();
  s.entries['L1:3'] = { status: 'open', at: '' };
  const items = buildItems(d);
  assert.equal(entryFor(items[3], s, d), null);
  assert.equal(currentItem(items, s, d)?.id, 'L1:3');
});

test('5x5 weight follows the AMRAP entered today', () => {
  const d = day();
  const items = buildItems(d);
  const supp = items[6] as Extract<typeof items[number], { type: 'set' }>;
  const s = session();
  const tm = { squat: 100 };
  assert.equal(plannedWeight(supp, s, d, tm), 75); // no AMRAP yet: sheet value
  s.entries['L1:5'] = { status: 'done', reps: 12, at: '' };
  assert.equal(plannedWeight(supp, s, d, tm), 85);
  s.entries['L1:5'] = { status: 'done', reps: 16, at: '' };
  assert.equal(plannedWeight(supp, s, d, tm), 95);
});

test('ops carry actual values and the deviation status', () => {
  const d = day();
  const items = buildItems(d);
  const it = items[4] as Extract<typeof items[number], { type: 'set' }>;
  const op = setOp(it, session(), { status: 'changed', weight: 82.5, reps: 3, note: 'knee', at: '' }, { weight: 85, reps: '3' });
  assert.equal(op.status, 'changed');
  assert.equal(op.actualWeight, 82.5);
  assert.equal(op.lift, 1);
  assert.equal(op.set, 4);
  assert.equal(setOp(it, session(), null, { weight: 85, reps: '3' }).status, 'undo');
});

test('rm row uses the weight actually lifted and leaves out skipped AMRAPs', () => {
  const d = day();
  const items = buildItems(d);
  const s = session();
  s.entries['L1:5'] = { status: 'changed', weight: 92.5, reps: 9, at: '' };
  s.entries['L2:5'] = { status: 'skipped', at: '' };
  const op = rmOp(items, s, d)!;
  assert.deepEqual(op.lifts, { squat: { weight: 92.5, reps: 9 } });
  assert.equal(op.id, 'rm-cycle15-w3d1-2026-09-28');
});

test('squat goes first when the day has it', () => {
  const d = day();
  d.lifts.reverse(); // bench + squat, like wide bench day
  assert.deepEqual(defaultLiftOrder(d), [1, 0]);
  const items = buildItems(d, defaultLiftOrder(d));
  assert.equal(items[0].id, 'L2:0'); // squat is the sheet's lift 2
  assert.deepEqual(defaultLiftOrder(day()), [0, 1]);
});

test('timing: seconds since the previous completion and since start', () => {
  const s = { ...session(), startedAt: '2026-09-28T10:00:00.000Z' };
  s.entries['L1:0'] = { status: 'done', at: '2026-09-28T10:02:00.000Z' };
  s.entries['L1:1'] = { status: 'done', at: '2026-09-28T10:05:30.000Z' };
  assert.deepEqual(timing(s, '2026-09-28T10:05:30.000Z', 'L1:1'), { doneAt: '2026-09-28T10:05:30.000Z', secsSincePrevious: 210, secsSinceStart: 330 });
});

test('tonnage counts logged sets only', () => {
  const d = day();
  const items = buildItems(d);
  const s = session();
  s.entries['L1:0'] = { status: 'done', at: 'x' };                        // 20 x 5
  s.entries['L1:4'] = { status: 'changed', weight: 80, reps: 3, at: 'x' }; // 80 x 3
  s.entries['L1:5'] = { status: 'skipped', at: 'x' };
  assert.equal(tonnage(items, s), 100 + 240);
});

test('doing a set out of order moves the cursor: next continues after it, not back at the top', () => {
  const d = day();
  const items = buildItems(d);
  const s = session();
  s.entries['L2:0'] = { status: 'done', at: 'x' }; // jumped to bench warm-up
  s.cursor = 'L2:0';
  assert.equal(currentItem(items, s, d)?.id, 'L2:1');
  // once that exercise is finished, back to the first open item from the top
  for (const it of items.slice(11, 22)) s.entries[it.id] = { status: 'done', at: 'x' };
  assert.equal(currentItem(items, s, d)?.id, 'L1:0');
  // pausing the exercise you jumped into also sends you back to the top
  s.entries = { 'L2:0': { status: 'done', at: 'x' } };
  s.paused = ['L2'];
  assert.equal(currentItem(items, s, d)?.id, 'L1:0');
});

test('paused groups never become current', () => {
  const d = day();
  const items = buildItems(d);
  const s = { ...session(), paused: ['L1'] };
  assert.equal(currentItem(items, s, d)?.id, 'L2:0');
  s.paused = ['L1', 'L2', 'A'];
  assert.equal(currentItem(items, s, d), null);
});

test('Start tapped long before the first set does not count as workout time', () => {
  const s = { ...session(), startedAt: '2026-09-28T15:42:00.000Z' };
  s.entries['L1:0'] = { status: 'done', at: '2026-09-28T16:40:49.000Z' };
  assert.equal(effectiveStart(s), '2026-09-28T16:39:19.000Z');
  assert.equal(timing(s, '2026-09-28T16:40:49.000Z', 'L1:0').secsSincePrevious, 90);
  const near = { ...session(), startedAt: '2026-09-28T16:35:00.000Z', entries: s.entries };
  assert.equal(effectiveStart(near), near.startedAt);
});

test('timing warnings: double tap on a working set, missed 5x5 set', () => {
  const d = day();
  const items = buildItems(d);
  const s = session();
  assert.equal(timingWarning(items[4], 3, items, s, d)?.kind, 'double');
  assert.equal(timingWarning(items[0], 3, items, s, d), null); // warm-ups tapped in a row are fine
  const w = timingWarning(items[6], 8 * 60, items, s, d);
  assert.equal(w?.kind, 'missed');
  assert.equal(w?.kind === 'missed' && w.next.id, 'L1:6.1');
  assert.equal(timingWarning(items[6], 3 * 60, items, s, d), null);
});

test('rounds past the sheet\'s 5 go to the log only', () => {
  const s = session();
  const e = { status: 'done' as const, at: '2026-09-28T10:00:00.000Z', detail: [{ index: 0, reps: 6 }] };
  assert.equal(roundOp(4, s, e, 5).type, 'assist_round');
  const extra = roundOp(5, s, e, 5);
  assert.equal(extra.type, 'extra');
  assert.equal(extra.note, '#1: 6');
});

test('exercises planned by time get their seconds; counted reps do not', () => {
  assert.deepEqual(['30s', '35 s', '45 sec', '1 min', '1.5min', '30S'].map(holdSecs), [30, 35, 45, 60, 90, 30]);
  assert.deepEqual([12, '12', '8-10', '', null, undefined, '3 sets', '0s', '5+'].map(holdSecs), Array(9).fill(null));
});

test('an exercise left out in one round stays left out in the next; fewer reps do not carry over', () => {
  const s: Session = { cycle: 'cycle9', week: 1, day: 1, date: '2026-09-29', startedAt: '2026-09-29T16:00:00.000Z', entries: {
    'A:1': { status: 'done', at: '2026-09-29T17:00:00.000Z', detail: [{ index: 0, reps: 0 }, { index: 2, reps: 7 }] },
    'A:2': { status: 'open', at: '2026-09-29T17:05:00.000Z', detail: [{ index: 0, reps: 0 }] },
  } };
  assert.deepEqual([0, 1, 2, 3].map((r) => carriedDetail(r, s)), [[], [], [{ index: 0, reps: 0 }], []]);
});
