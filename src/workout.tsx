// The workout screen's parts: what to do now (one set or one assistance round), and
// what has been done so far. SessionView holds the state and decides what is "now".

import { useState } from 'preact/hooks';
import type { Bootstrap, Day } from './api.ts';
import { tap } from './fx.ts';
import { plateSteps, type Loading } from './plates.ts';
import {
  entryFor, exercisesToday, groupOf, holdSecs, plannedReps, roundActual, type Entry, type Item, type Session,
} from './session.ts';
import { bestE1rm, e1rm, liftHistory, repPrAt, repsToBeat, sameWeekIn } from './stats.ts';
import { BAR, kg, kg1, LIFT_LABEL, Plates, Stepper } from './ui.tsx';

export type SetItem = Item & { type: 'set' };
export type RoundItem = Item & { type: 'round' };

export const liftName = (l: { key: string | null; name: string }) => (l.key ? LIFT_LABEL[l.key] : l.name);
const now = () => new Date().toISOString();

/** One button per exercise with how far it is; tapping one looks at it (and continues there once a set is logged). */
export function ExerciseTabs({ items, session, day, order, active, onPick }: {
  items: Item[]; session: Session; day: Day; order: number[]; active: string | null; onPick: (group: string) => void;
}) {
  const groups = [...order.map((li) => ({ id: `L${li + 1}`, name: liftName(day.lifts[li]) })), { id: 'A', name: 'Assistance' }];
  return (
    <div class="ex-tabs">
      {groups.map((g) => {
        const its = items.filter((it) => groupOf(it) === g.id);
        if (!its.length) return null;
        const done = its.filter((it) => entryFor(it, session, day)).length;
        const all = done === its.length;
        return (
          <button key={g.id} class={`ex-tab ${active === g.id ? 'on' : ''} ${all ? 'all' : ''}`} onClick={() => onPick(g.id)}>
            <b>{g.name}</b>
            <small>{all ? '✓ done' : `${done} of ${its.length}`}</small>
            <i style={{ width: `${(done / its.length) * 100}%` }} />
          </button>
        );
      })}
    </div>
  );
}

/** "Warm-up 2 of 3", "Top set", "Back-off 4 of 5". */
function setTitle(item: SetItem): string {
  const { row, sub, liftRef } = item;
  if (row.kind === 'amrap') return 'Top set';
  if (row.kind === 'supplemental') return `Back-off ${sub + 1} of ${Math.max(1, row.sets || 5)}`;
  const same = liftRef.sets.filter((s) => s.kind === row.kind);
  return `${row.kind === 'warmup' ? 'Warm-up' : 'Main set'} ${same.indexOf(row) + 1} of ${same.length}`;
}

/** The set to do (or, when tapped below, a set to correct): what to load, how many reps, one button. */
export function NowSet({ item, entry, planned, loading, prev, data, week, resting, onRecord, onCancel }: {
  item: SetItem; entry: Entry | null; planned: { weight: number; reps: string }; loading: Loading; prev: number[];
  data: Bootstrap; week: number; resting: boolean;
  onRecord: (e: Entry | null) => void; onCancel: (() => void) | null;
}) {
  const amrap = item.row.kind === 'amrap' && item.row.cap == null;
  const target = plannedReps(item.row);
  const key = item.liftRef.key;
  const list = amrap && key ? liftHistory(data.history, key) : [];
  // Start the counter of a top set at what you did last cycle in this week, so it's a few taps either way.
  const lastCycle = amrap && key ? sameWeekIn(data.previous, week, key) : null;
  const [reps, setReps] = useState(entry?.reps ?? (amrap ? Math.max(target, lastCycle?.reps ?? target) : target));
  const [weight, setWeight] = useState(entry?.weight ?? planned.weight);
  const [note, setNote] = useState(entry?.note ?? '');
  const [more, setMore] = useState(false);

  const otherWeight = Math.abs(weight - loading.total) > 1e-9;
  const perSide = (weight - BAR) / 2;
  const { remove, add } = plateSteps(prev, loading.perSide);
  const best = bestE1rm(list), pr = repPrAt(list, weight), last = list[list.length - 1];
  const goals = amrap ? [
    last && { reps: repsToBeat(last.e1rm - 1e-6, weight), label: 'last time' },
    pr && { reps: pr.reps + 1, label: `most at ${kg(weight)} kg` },
    best && { reps: repsToBeat(best.e1rm, weight), label: '1RM record' },
  ].filter((g): g is { reps: number; label: string } => !!g).sort((a, b) => a.reps - b.reps) : [];

  const save = () => {
    // A top set of 0 reps means it failed: log it as skipped so it doesn't skew the 1RM.
    if (item.row.kind === 'amrap' && reps === 0) { onRecord({ status: 'skipped', note: note || 'failed (0 reps)', at: now() }); return; }
    const changed = Math.abs(weight - planned.weight) > 1e-9 || (!amrap && reps !== target);
    onRecord({ status: changed ? 'changed' : 'done', weight, reps, note: note || undefined, at: now() });
  };

  return (
    <section class={`card now ${entry ? 'fixing' : ''}`}>
      <div class="now-top">
        <span class="now-what">{entry ? 'Correct: ' : resting ? 'Next: ' : ''}{liftName(item.liftRef)} · {setTitle(item)}</span>
        {onCancel && <button class="btn small ghost" onClick={onCancel}>✕</button>}
      </div>
      <div class="now-load">
        <div class="now-side">
          {perSide > 0 ? <><b>{kg(perSide)}</b><span>kg each side</span></> : <b class="bar">Empty bar</b>}
        </div>
        <div class="now-total"><b>{kg(weight)} kg</b><small>with the bar</small></div>
      </div>
      {!otherWeight && loading.perSide.length > 0 && (
        <div class="now-plates">
          <Plates loading={loading} bare />
          <span class="steps">
            {!remove.length && !add.length && <small>plates stay</small>}
            {remove.map((p, i) => <span key={`r${i}`} class="step off">−{p}</span>)}
            {add.map((p, i) => <span key={`a${i}`} class="step on">+{p}</span>)}
          </span>
        </div>
      )}
      <div class="now-reps">
        <Stepper value={reps} step={1} min={0} onChange={(v) => { tap(); setReps(v); }} big />
        <span class="now-plan">
          reps
          <small>{amrap ? `at least ${target}, as many as you can` : item.row.cap != null ? `stop at ${item.row.cap}` : reps === target ? 'as planned' : `plan was ${target}`}</small>
        </span>
      </div>
      {goals.length > 0 && (
        <div class="now-goals">
          {goals.map((g) => (
            <button key={g.label} class={reps >= g.reps ? 'hit' : ''} onClick={() => setReps(g.reps)}><b>{g.reps}</b><small>{g.label}</small></button>
          ))}
        </div>
      )}
      {amrap && <small class="now-est">estimated 1RM {kg1(e1rm(weight, reps))} kg{best && e1rm(weight, reps) > best.e1rm ? ' ★ record' : ''}</small>}
      {more && (
        <div class="change-form">
          <label>Weight with the bar <Stepper value={weight} step={2.5} min={0} onChange={setWeight} /></label>
          <input type="text" class="text-input" placeholder="note (optional)" value={note} onInput={(e) => setNote(e.currentTarget.value)} />
        </div>
      )}
      <button class="btn done-btn" onClick={save}>{entry ? `Save ${reps} reps` : amrap && reps === 0 ? 'Skip (0 reps)' : `✓ Done, ${reps} rep${reps === 1 ? '' : 's'}`}</button>
      <div class="now-small">
        {!more && <button class="btn small ghost" onClick={() => setMore(true)}>Other weight or note</button>}
        {entry
          ? <button class="btn small ghost" onClick={() => onRecord(null)}>Not done</button>
          : <button class="btn small ghost" onClick={() => onRecord({ status: 'skipped', note: note || undefined, at: now() })}>Skip this set</button>}
      </div>
    </section>
  );
}

const KIND_ROWS: { title: string; kinds: string[] }[] = [
  { title: 'Warm-up', kinds: ['warmup'] },
  { title: 'Main', kinds: ['main', 'amrap'] },
  { title: 'Back-off', kinds: ['supplemental'] },
];

/** All sets of a lift with what was really done; tap one to correct it or to do it next. */
export function SetGrid({ its, session, day, plannedOf, selected, currentId, onPick }: {
  its: SetItem[]; session: Session; day: Day; plannedOf: (it: SetItem) => { weight: number; reps: string };
  selected: string | null; currentId: string | null; onPick: (id: string) => void;
}) {
  return (
    <div class="set-grid">
      {KIND_ROWS.map(({ title, kinds }) => {
        const row = its.filter((it) => kinds.includes(it.row.kind));
        if (!row.length) return null;
        return (
          <div class="set-row" key={title}>
            <small>{title}</small>
            <div>
              {row.map((it) => {
                const e = entryFor(it, session, day);
                const w = e?.weight ?? plannedOf(it).weight;
                const side = (w - BAR) / 2;
                const top = it.row.kind === 'amrap';
                return (
                  <button key={it.id} class={`set-chip ${e ? e.status : ''} ${it.id === currentId ? 'current' : ''} ${it.id === selected ? 'sel' : ''} ${top ? 'top' : ''}`} onClick={() => onPick(it.id)}>
                    <b>{side > 0 ? kg(side) : 'bar'}</b>
                    <span>{e?.status === 'skipped' ? 'skipped' : `× ${e?.reps ?? plannedOf(it).reps}`}</span>
                  </button>
                );
              })}
            </div>
          </div>
        );
      })}
      <small class="grid-key">kg each side × reps · green = done · tap a set to correct it</small>
    </div>
  );
}

type Detail = NonNullable<Entry['detail']>;
const asNumber = (r: number | string | null) => (typeof r === 'number' ? r : /^\s*\d+\s*$/.test(String(r ?? '')) ? Number(r) : null);

/** One assistance round: every exercise with its reps (or timer) in reach, then one button for the round. */
export function NowRound({ round, total, day, session, entry, carried, lastTime, onTimer, onRecord, onCancel, onExercise }: {
  round: RoundItem; total: number; day: Day; session: Session; entry: Entry | null; carried: Detail;
  lastTime: { index: number; name: string; weight: number | string | null; reps: number | string | null }[];
  onTimer: (name: string, secs: number) => void; onRecord: (e: Entry | null) => void; onCancel: (() => void) | null;
  onExercise: (index: number) => void;
}) {
  const exercises = exercisesToday(day, session);
  // Reps that differ from the plan, by exercise; 0 = left out.
  const [other, setOther] = useState<Record<number, number>>(() => Object.fromEntries((entry ? entry.detail ?? [] : carried).map((d) => [d.index, Number(d.reps)])));
  const set = (index: number, reps: number | null) => {
    tap();
    const next = { ...other };
    if (reps == null) delete next[index]; else next[index] = reps;
    setOther(next);
  };
  const detail = exercises.flatMap((x) => (other[x.index] == null || other[x.index] === asNumber(x.reps) ? [] : [{ index: x.index, reps: other[x.index] }]));
  return (
    <section class={`card now ${entry ? 'fixing' : ''}`}>
      <div class="now-top">
        <span class="now-what">{entry ? 'Correct: ' : ''}Assistance · Round {round.round + 1} of {total}</span>
        {onCancel && <button class="btn small ghost" onClick={onCancel}>✕</button>}
      </div>
      {exercises.map((x) => {
        const plan = asNumber(x.reps), secs = holdSecs(x.reps), out = other[x.index] === 0;
        const prev = lastTime.find((p) => p.index === x.index && p.name.toLowerCase() === x.name.toLowerCase());
        return (
          <div class={`round-ex ${out ? 'out' : ''}`} key={x.index}>
            <span class="round-name" onClick={() => onExercise(x.index)}>
              <b>{x.name}</b>
              <small>{[x.weight ? `${kg(x.weight)} kg` : null, out ? 'left out' : secs ? null : plan == null ? `${x.reps ?? 'no reps planned'}` : null, prev?.reps ? `last time ${prev.reps}` : null].filter(Boolean).join(' · ')}</small>
            </span>
            {out ? <button class="btn small" onClick={() => set(x.index, null)}>Put back</button>
              : <>
                {secs ? <button class="btn timer" onClick={() => onTimer(x.name, secs)}>▶ {secs} s</button>
                  : plan != null && <Stepper value={other[x.index] ?? plan} step={1} min={0} onChange={(v) => set(x.index, v)} />}
                <button class="leave-out" aria-label={`Leave out ${x.name}`} onClick={() => set(x.index, 0)}>✕</button>
              </>}
          </div>
        );
      })}
      <button class="btn done-btn" onClick={() => onRecord({ status: 'done', at: now(), detail: detail.length ? detail : undefined })}>
        {entry ? `Save round ${round.round + 1}` : `✓ Round ${round.round + 1} done`}
      </button>
      {entry && <div class="now-small"><button class="btn small ghost" onClick={() => onRecord(null)}>Not done</button></div>}
    </section>
  );
}

/** What every round got, exercise by exercise. Tap a round to correct it. */
export function RoundTable({ rounds, day, session, currentId, selected, onPick }: {
  rounds: RoundItem[]; day: Day; session: Session; currentId: string | null; selected: string | null; onPick: (id: string) => void;
}) {
  const exercises = exercisesToday(day, session);
  const cols = rounds.map((it) => {
    const e = entryFor(it, session, day);
    // Rounds read back from the sheet have their reps there.
    const reps = !e ? null : session.entries[it.id] ? roundActual(day, session, e) : exercises.reduce<(number | string | null)[]>((out, x) => {
      out[x.index] = day.assistance.find((a) => a.index === x.index)?.roundReps?.[it.round] ?? x.reps;
      return out;
    }, [null, null, null, null]);
    return { it, reps };
  });
  return (
    <table class="round-table">
      <thead>
        <tr>
          <th />
          {cols.map(({ it, reps }) => (
            <th key={it.id}>
              <button class={`${reps ? 'done' : ''} ${it.id === currentId ? 'current' : ''} ${it.id === selected ? 'sel' : ''}`} onClick={() => onPick(it.id)}>{reps ? '✓' : it.round + 1}</button>
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {exercises.map((x) => (
          <tr key={x.index}>
            <td>{x.name}</td>
            {cols.map(({ it, reps }) => <td key={it.id} class={reps && String(reps[x.index]) !== String(x.reps) ? 'off' : ''}>{reps ? reps[x.index] ?? '✓' : '·'}</td>)}
          </tr>
        ))}
      </tbody>
    </table>
  );
}
