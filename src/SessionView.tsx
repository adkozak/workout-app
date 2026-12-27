import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { Assistance, Bootstrap, Config, Day } from './api.ts';
import { confetti, goBeep, restOver, tap, unlockAudio } from './fx.ts';
import { planLoadings, type Inventory, type Loading } from './plates.ts';
import { enqueue as enqueueOps, onSync, syncState, type SyncState } from './queue.ts';
import {
  assistOp, buildItems, carriedDetail, currentItem, defaultLiftOrder, effectiveStart, entryFor, exercisesToday, extraOp, findDay, finishTime, groupOf, isStale,
  plannedReps, plannedWeight, previousCompletion, REST_SECS, restFor, rmOp, roundActual, roundOp, setOp, summaryOp, timing, timingWarning,
  tonnage, uuid, type Entry, type Extra, type Item, type Session,
} from './session.ts';
import { bestE1rm, e1rm, liftHistory, repPrAt, sameWeekIn } from './stats.ts';
import { AmrapPanel, BAR, LIFT_LABEL, LiftHeader, PlateStrip, Stepper, kg, kg1, shortDate } from './ui.tsx';
import { ExerciseTabs, liftName, NowRound, NowSet, RoundTable, SetGrid, type RoundItem, type SetItem } from './workout.tsx';

interface Rest { endsAt: number; total: number }
interface Toast { text: string; sub?: string; actions?: { label: string; run: () => void }[] }

interface Props {
  cfg: Config;
  data: Bootstrap;
  session: Session;
  setSession: (s: Session | null) => void;
  inventory: Inventory;
  setInventory: (i: Inventory) => void;
  onClose: () => void;
  /** Loads the sheet again without closing the workout. */
  onReload: () => void;
  syncing: boolean;
  /** Latest heart rate the watch shared, if it is in this workout too. */
  watchHr: { bpm: number; at: string } | null;
}

const mins = (secs: number) => Math.round(secs / 60);
const clock = (secs: number) => {
  const s = Math.max(0, Math.round(secs));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}` : `${m}:${String(r).padStart(2, '0')}`;
};

function useNow(ms = 1000): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

export function SessionView({ cfg, data, session, setSession, inventory, setInventory, onClose, onReload, syncing, watchHr }: Props) {
  // A practice workout never writes to the sheet.
  const enqueue: typeof enqueueOps = (c, ...ops) => { if (!session.practice) enqueueOps(c, ...ops); };
  const day = session.cycle === data.cycle.name ? findDay(data.cycle, session.week, session.day) : null;
  const order = session.liftOrder ?? (day ? defaultLiftOrder(day) : []);
  const rounds = session.roundCount ?? day?.rounds.length ?? 0;
  const items = useMemo(() => (day ? buildItems(day, order, rounds) : []), [day, order.join(), rounds]);
  /** A set or round tapped to correct it or do it next. */
  const [editing, setEditing] = useState<string | null>(null);
  /** An exercise tapped at the top; null follows the workout. */
  const [look, setLook] = useState<string | null>(null);
  const [swapping, setSwapping] = useState<number | null>(null);
  const [rest, setRest] = useState<Rest | null>(null);
  const [hold, setHold] = useState<Hold | null>(null);
  const [toast, setToast] = useState<Toast | null>(null);
  const [sync, setSync] = useState<SyncState>(syncState());
  useEffect(() => onSync(setSync), []);
  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), toast.actions ? 10000 : 5000);
    return () => clearTimeout(t);
  }, [toast]);
  useWakeLock(!session.finishedAt);

  const current = day ? currentItem(items, session, day) : null;
  // A new set to do or to correct: bring it into view.
  useEffect(() => { window.scrollTo({ top: 0, behavior: 'smooth' }); }, [current?.id, editing, look]);

  if (!day) {
    return (
      <main class="empty">
        <p>This workout ({session.cycle} week {session.week} day {session.day}) is not in what the app loaded ({data.cycle.name}).
          Nothing is lost: finished sets are in the sheet, unsent ones stay queued.
          If the {session.cycle} tab still exists, load the sheet again.</p>
        <button class="btn primary" disabled={syncing} onClick={onReload}>{syncing ? 'Loading…' : 'Load the sheet again'}</button>
        <button class="btn" onClick={() => { setSession(null); onClose(); }}>Discard it</button>
      </main>
    );
  }

  const plannedOf = (it: SetItem) => ({ weight: plannedWeight(it, session, day, data.cycle.tm), reps: it.row.reps });

  // Plate plan per lift, over the weights actually used so far and planned for the rest.
  const lifts = order.map((li) => {
    const lift = day.lifts[li];
    const its = items.filter((it): it is SetItem => it.type === 'set' && it.lift === li + 1);
    const weights = its.map((it) => session.entries[it.id]?.weight ?? plannedOf(it).weight);
    return { li, lift, its, loadings: planLoadings(weights, inventory, BAR) };
  });
  const loadingOf = (it: SetItem): { loading: Loading; prev: number[] } => {
    const l = lifts.find((x) => x.lift === it.liftRef)!;
    const i = l.its.indexOf(it);
    return { loading: l.loadings[i], prev: i > 0 ? l.loadings[i - 1].perSide : [] };
  };

  const opFor = (item: Item, s: Session, entry: Entry | null) => (item.type === 'set'
    ? setOp(item, s, entry, { weight: plannedOf(item).weight, reps: item.row.reps })
    : roundOp(item.round, s, entry, day.rounds.length, roundActual(day, s, entry ?? session.entries[item.id])));

  const record = (item: Item, entry: Entry | null, base = session) => {
    unlockAudio();
    tap();
    const entries = { ...base.entries, [item.id]: entry ?? { status: 'open' as const, at: new Date().toISOString() } };
    // The cursor follows you: after a set done out of order, "next" continues from there;
    // after an undo, the undone set is next.
    const next = { ...base, entries, cursor: item.id };
    if (base.paused?.includes(groupOf(item))) next.paused = base.paused.filter((g) => g !== groupOf(item));
    const correcting = !!entryFor(item, base, day);
    setSession(next);
    setEditing(null);
    setLook(null);
    setHold(null);
    enqueue(cfg, opFor(item, next, entry));
    if (correcting) return next; // no rest, no double-tap check
    if (entry && entry.status !== 'skipped') {
      const secs = restFor(item);
      setRest(secs > 0 ? { endsAt: Date.now() + secs * 1000, total: secs } : null);
    }
    if (item.type === 'set' && item.row.kind === 'amrap' && item.row.cap == null && entry?.reps && entry.status !== 'skipped' && item.liftRef.key) {
      celebrate(item, entry);
    } else if (entry && entry.status !== 'skipped') {
      warn(item, entry, next);
    }
    return next;
  };

  const warn = (item: Item, entry: Entry, s: Session) => {
    const w = timingWarning(item, timing(s, entry.at, item.id).secsSincePrevious, items, s, day);
    if (w?.kind === 'double') {
      setToast({
        text: `Two sets ${w.secs} s apart`, sub: 'Double tap?',
        actions: [{ label: 'Undo last', run: () => { record(item, null, s); setRest(null); } }],
      });
    } else if (w?.kind === 'missed') {
      const mid = new Date((Date.parse(previousCompletion(s, entry.at, item.id)) + Date.parse(entry.at)) / 2).toISOString();
      setToast({
        text: `${clock(w.secs)} since the last one`, sub: 'Did you do two without tapping?',
        actions: [{ label: 'Mark one more done', run: () => { record(w.next, { status: 'done', at: mid, weight: w.next.type === 'set' ? plannedOf(w.next).weight : undefined, reps: w.next.type === 'set' ? plannedReps(w.next.row) : undefined }, s); } }],
      });
    }
  };

  const startHold = (name: string, secs: number) => {
    unlockAudio();
    tap();
    setRest(null);
    setHold({ name, secs, startsAt: Date.now() + HOLD_READY_SECS * 1000 });
  };

  const addExtra = (x: Omit<Extra, 'id' | 'at'>, exercise: string) => {
    tap();
    const extra: Extra = { ...x, id: `X+${uuid().slice(0, 8)}`, at: new Date().toISOString() };
    const next = { ...session, extras: [...(session.extras ?? []), extra] };
    setSession(next);
    enqueue(cfg, extraOp(extra, next, exercise));
    const secs = REST_SECS;
    setRest({ endsAt: Date.now() + secs * 1000, total: secs });
  };
  const removeExtra = (x: Extra, exercise: string) => {
    const next = {
      ...session,
      extras: (session.extras ?? []).filter((e) => e.id !== x.id),
      removedExtras: [...(session.removedExtras ?? []), x.id], // so the watch's copy doesn't bring it back
    };
    setSession(next);
    enqueue(cfg, extraOp(x, next, exercise, true));
  };
  const changeExercise = (index: number, name: string, values: { weight: number | null; reps: number | string | null; note?: string }) => {
    const entry: Entry = {
      status: 'done', at: new Date().toISOString(), name,
      weight: values.weight ?? undefined, reps: typeof values.reps === 'number' ? values.reps : undefined, note: values.note,
    };
    const next = { ...session, entries: { ...session.entries, [`X:${index}`]: entry } };
    setSession(next);
    enqueue(cfg, assistOp(next, index, name, values));
  };

  const celebrate = (item: SetItem, entry: Entry) => {
    const list = liftHistory(data.history, item.liftRef.key!);
    const w = entry.weight ?? plannedOf(item).weight;
    const est = e1rm(w, entry.reps!);
    const best = bestE1rm(list);
    const pr = repPrAt(list, w);
    if (best && est > best.e1rm) {
      confetti();
      setToast({ text: `New ${liftName(item.liftRef)} e1RM PR: ${kg1(est)}`, sub: `previous best ${kg1(best.e1rm)} · +${kg1(est - best.e1rm)} kg` });
    } else if (pr && entry.reps! > pr.reps) {
      confetti();
      setToast({ text: `Rep PR: ${kg(w)} × ${entry.reps}`, sub: `previous ${pr.reps} reps` });
    } else if (best) {
      setToast({ text: `e1RM ${kg1(est)}`, sub: `${kg1(best.e1rm - est)} kg below your best` });
    }
  };

  const finish = () => {
    const op = rmOp(items, session, day);
    if (op) enqueue(cfg, op);
    setSession({ ...session, finishedAt: finishTime(session) });
    setRest(null);
  };
  /** Leaving keeps what was logged; AMRAPs also go to rm calc so stats and history see them. */
  const leave = () => {
    const op = rmOp(items, session, day);
    if (op) enqueue(cfg, op);
    setSession(null);
    onClose();
  };

  if (session.finishedAt) {
    return (
      <Summary data={data} session={session} items={items} day={day} sync={sync} onClose={(rpe, note) => {
        const secs = (Date.parse(session.finishedAt!) - Date.parse(effectiveStart(session))) / 1000;
        enqueue(cfg, summaryOp(session, { secs, tonnage: tonnage(items, session) }, rpe, note));
        setSession(null);
        onClose();
      }} />
    );
  }

  const open = (it: Item) => !entryFor(it, session, day);
  const picked = items.find((it) => it.id === editing) ?? null;
  const focus = picked ?? (look ? items.find((it) => groupOf(it) === look && open(it)) ?? null : current ?? items.find(open) ?? null);
  const group = look ?? (focus ? groupOf(focus) : null);
  const allDone = !items.some(open);
  const loggedAnything = Object.keys(session.entries).length > 0;
  const shownLift = lifts.find((l) => `L${l.li + 1}` === group);
  const roundItems = items.filter((it): it is RoundItem => it.type === 'round');
  const extras = (session.extras ?? []).filter((x) => x.group === group);
  const pick = (id: string) => setEditing(id === editing ? null : id);
  const grid = (l: (typeof lifts)[number]) => (
    <SetGrid its={l.its} session={session} day={day} plannedOf={plannedOf} selected={editing} currentId={focus?.id ?? null} onPick={pick} />
  );

  return (
    <main class="session">
      <header class="session-head">
        <div class="session-line">
          <b>W{session.week} D{session.day}</b>
          <LiveStats session={session} items={items} day={day} watchHr={watchHr} />
          {session.practice ? <small class="practice-tag">PRACTICE, nothing is saved</small> : <SyncBadge sync={sync} />}
        </div>
        <ExerciseTabs items={items} session={session} day={day} order={order} active={group}
          onPick={(g) => { setEditing(null); setLook(g === group && !look ? null : g); }} />
      </header>

      {isStale(session) && (
        <section class="card stale">
          <p>This workout is from <b>{shortDate(session.date)}</b> and was never finished.</p>
          <div class="btn-row">
            <button class="btn primary" onClick={finish}>Finish it</button>
            <button class="btn" onClick={() => { if (confirm('Leave it? What you logged stays in the sheet.')) leave(); }}>Leave it</button>
          </div>
          <small class="muted">Finishing ends it at its last logged set.</small>
        </section>
      )}

      {allDone && !picked && (
        <section class="card now all-done">
          <h2>All done 💪</h2>
          <button class="btn done-btn" onClick={finish}>Finish workout</button>
        </section>
      )}

      {focus?.type === 'set' && (
        <NowSet key={`${focus.id}|${plannedOf(focus).weight}`} item={focus} entry={entryFor(focus, session, day)} planned={plannedOf(focus)} {...loadingOf(focus)}
          data={data} week={session.week} resting={!!rest}
          onRecord={(e) => record(focus, e)} onCancel={picked ? () => setEditing(null) : null} />
      )}
      {focus?.type === 'round' && (swapping != null ? (
        <section class="card">
          {exercisesToday(day, session).filter((x) => x.index === swapping).map((x) => (
            <AssistEditor key={x.index} name={x.name} weight={x.weight} reps={x.reps} onCancel={() => setSwapping(null)}
              onSave={(v) => { changeExercise(x.index, v.name, v); setSwapping(null); }} />
          ))}
        </section>
      ) : (
        <NowRound key={focus.id} round={focus} total={roundItems.length} day={day} session={session} entry={entryFor(focus, session, day)}
          carried={carriedDetail(focus.round, session)} lastTime={previousAssistance(data, session.week, session.day)}
          onTimer={startHold} onRecord={(e) => record(focus, e)} onCancel={picked ? () => setEditing(null) : null} onExercise={setSwapping} />
      ))}

      {shownLift && (
        <section class="card">
          {grid(shownLift)}
          {extras.map((x) => (
            <div class="item extra" key={x.id} onClick={() => { if (confirm(`Remove extra set ${kg(x.weight ?? 0)} × ${x.reps}?`)) removeExtra(x, shownLift.lift.key ?? shownLift.lift.name); }}>
              <span class="icon">✚</span>
              <span class="what"><b>{kg(x.weight ?? 0)}</b> × {x.reps} <small class="muted">{x.label}{x.note ? ` · ${x.note}` : ''}</small></span>
              <span class="side">extra</span>
            </div>
          ))}
        </section>
      )}
      {group === 'A' && roundItems.length > 0 && (
        <section class="card">
          <h3>What you did each round</h3>
          <RoundTable rounds={roundItems} day={day} session={session} currentId={focus?.id ?? null} selected={editing} onPick={pick} />
          <small class="muted">Tap a round number to correct it, or an exercise name above to change it for today.</small>
        </section>
      )}
      {!group && (
        <section class="card">
          {lifts.map((l) => <div key={l.li}><h3>{liftName(l.lift)}</h3>{grid(l)}</div>)}
          {roundItems.length > 0 && <><h3>Assistance</h3><RoundTable rounds={roundItems} day={day} session={session} currentId={null} selected={editing} onPick={pick} /></>}
        </section>
      )}

      <details class="card more">
        <summary>More: plates, extra set, records, leave</summary>
        <PlateStrip inventory={inventory} onChange={setInventory} />
        {order.length > 1 && (
          <button class="btn wide" onClick={() => setSession({ ...session, liftOrder: [...order].reverse() })}>Do {liftName(day.lifts[order[1]])} before {liftName(day.lifts[order[0]])}</button>
        )}
        {roundItems.length > 0 && (
          <div class="more-row">
            <span>Assistance rounds today</span>
            <Stepper value={rounds} step={1} min={Math.max(1, roundItems.filter((it) => !open(it)).length)} onChange={(n) => setSession({ ...session, roundCount: Math.min(10, n) })} />
          </div>
        )}
        {shownLift && (
          <>
            <ExtraSetButton defaultWeight={[...shownLift.its].reverse().map((it) => entryFor(it, session, day)).find((e) => e?.weight)?.weight ?? shownLift.its[shownLift.its.length - 1]?.row.weight ?? 20}
              onAdd={(w, r, note) => addExtra({ group: group!, label: 'extra set', weight: w, reps: r, note }, shownLift.lift.key ?? shownLift.lift.name)} />
            <h3>{liftName(shownLift.lift)} records</h3>
            <LiftHeader lift={shownLift.lift} list={shownLift.lift.key ? liftHistory(data.history, shownLift.lift.key) : []} data={data} hideTitle />
            {shownLift.its.filter((it) => it.row.kind === 'amrap' && it.row.cap == null && it.liftRef.key).map((it) => (
              <AmrapPanel key={it.id} set={{ ...it.row, weight: plannedOf(it).weight }} lift={it.liftRef} liftKey={it.liftRef.key!} list={liftHistory(data.history, it.liftRef.key!)} week={session.week} data={data} />
            ))}
          </>
        )}
        {!allDone && <button class="btn finish" onClick={() => { if (confirm('Not everything is ticked. Finish anyway?')) finish(); }}>Finish workout now</button>}
        <button class="btn ghost wide" onClick={() => {
          if (confirm(loggedAnything ? 'Leave this workout? What you logged stays in the sheet, and you can continue it later today.' : 'Leave this workout?')) leave();
        }}>
          Leave without finishing
        </button>
      </details>

      {toast && (
        <div class="toast" onClick={() => setToast(null)}>
          <b>{toast.text}</b>
          {toast.sub && <small>{toast.sub}</small>}
          {toast.actions && (
            <div class="btn-row">
              {toast.actions.map((a) => <button key={a.label} class="btn primary" onClick={(e) => { e.stopPropagation(); a.run(); setToast(null); }}>{a.label}</button>)}
              <button class="btn ghost">Keep</button>
            </div>
          )}
        </div>
      )}
      {hold ? <HoldTimer key={hold.startsAt} hold={hold} onAgain={() => startHold(hold.name, hold.secs)} onClose={() => setHold(null)} />
        : rest && !allDone && <RestTimer rest={rest} onChange={setRest} />}
    </main>
  );
}

/** Elapsed time, kg moved, and when you'll be done at the current pace. */
function LiveStats({ session, items, day, watchHr }: { session: Session; items: Item[]; day: Day; watchHr: Props['watchHr'] }) {
  const now = useNow();
  const hr = watchHr && now - Date.parse(watchHr.at) < 60000 ? watchHr.bpm : null;
  const elapsed = (now - Date.parse(effectiveStart(session))) / 1000;
  const completions = Object.values(session.entries).filter((e) => e.status !== 'open' && e.at).length + (session.extras?.length ?? 0);
  const remaining = items.filter((it) => !entryFor(it, session, day));
  const pace = completions >= 3 ? elapsed / completions : null;
  const left = remaining.reduce((t, it) => t + (pace ?? restFor(it) + 40), 0);
  const eta = new Date(now + left * 1000);
  return (
    <div class="live">
      <span>⏱ <b>{clock(elapsed)}</b></span>
      {hr != null && <span>♥ <b>{hr}</b></span>}
      {remaining.length > 0 && <span>done ~{eta.getHours()}:{String(eta.getMinutes()).padStart(2, '0')}</span>}
    </div>
  );
}

function previousAssistance(data: Bootstrap, week: number, day: number): Assistance[] {
  const src = week > 1 ? findDay(data.cycle, week - 1, day) : data.previous ? findDay(data.previous, 3, day) : null;
  return src?.assistance ?? [];
}

function ExtraSetButton({ defaultWeight, onAdd }: { defaultWeight: number; onAdd: (weight: number, reps: number, note: string) => void }) {
  const [open, setOpen] = useState(false);
  const [w, setW] = useState(defaultWeight);
  const [r, setR] = useState(5);
  const [note, setNote] = useState('');
  if (!open) return <button class="btn small ghost add-extra" onClick={() => { setW(defaultWeight); setOpen(true); }}>+ extra set</button>;
  return (
    <div class="item-card current">
      <div class="change-form">
        <label>Weight <Stepper value={w} step={2.5} min={0} onChange={setW} /></label>
        <label>Reps <Stepper value={r} step={1} min={0} onChange={setR} /></label>
        <input type="text" placeholder="note (optional): back-off, extra 5×5 set…" value={note} onInput={(e) => setNote(e.currentTarget.value)} />
      </div>
      <div class="btn-row">
        <button class="btn primary" onClick={() => { onAdd(w, r, note); setOpen(false); setNote(''); }}>Add set ✓</button>
        <button class="btn ghost" onClick={() => setOpen(false)}>Cancel</button>
      </div>
    </div>
  );
}

function AssistEditor({ name, weight, reps, onSave, onCancel }: {
  name: string; weight: number | null; reps: number | string | null;
  onSave: (v: { name: string; weight: number | null; reps: number | string | null; note?: string }) => void; onCancel: () => void;
}) {
  const [n, setN] = useState(name);
  const [w, setW] = useState(weight ?? 0);
  const [r, setR] = useState(typeof reps === 'number' ? reps : parseInt(String(reps ?? ''), 10) || 0);
  const [text, setText] = useState(typeof reps === 'string' && Number.isNaN(parseInt(reps, 10)) ? reps : '');
  const [note, setNote] = useState('');
  return (
    <div class="item-card current">
      <input type="text" value={n} onInput={(e) => setN(e.currentTarget.value)} />
      <div class="change-form">
        <label>Weight <Stepper value={w} step={1} min={0} onChange={setW} /></label>
        <label>Reps <Stepper value={r} step={1} min={0} onChange={setR} /></label>
        <input type="text" placeholder="or free text, e.g. 30s" value={text} onInput={(e) => setText(e.currentTarget.value)} />
        <input type="text" placeholder="note (optional)" value={note} onInput={(e) => setNote(e.currentTarget.value)} />
      </div>
      <div class="btn-row">
        <button class="btn primary" onClick={() => onSave({ name: n, weight: w || null, reps: text || r, note: note || undefined })}>Save</button>
        <button class="btn ghost" onClick={onCancel}>Cancel</button>
      </div>
    </div>
  );
}

/** A countdown for an exercise done by time (carries, planks): a few seconds to pick up the weight, then the time. */
const HOLD_READY_SECS = 5;
interface Hold { name: string; secs: number; startsAt: number }

function HoldTimer({ hold, onAgain, onClose }: { hold: Hold; onAgain: () => void; onClose: () => void }) {
  const now = useNow(100);
  const signalled = useRef<'ready' | 'on' | 'over'>('ready');
  const ready = Math.ceil((hold.startsAt - now) / 1000);
  const left = Math.ceil((hold.startsAt + hold.secs * 1000 - now) / 1000);
  const phase = ready > 0 ? 'ready' : left > 0 ? 'on' : 'over';
  useEffect(() => {
    if (phase === signalled.current) return;
    signalled.current = phase;
    if (phase === 'on') goBeep();
    else if (phase === 'over') restOver();
  }, [phase]);
  return (
    <div class={`rest hold ${phase}`}>
      <div class="rest-bar" style={{ width: `${phase === 'on' ? Math.max(0, Math.min(1, (hold.startsAt + hold.secs * 1000 - now) / (hold.secs * 1000))) * 100 : phase === 'ready' ? 100 : 0}%` }} />
      <div class="rest-main">
        <span class="rest-time">{phase === 'ready' ? `Ready… ${ready}` : phase === 'on' ? clock(left) : 'Time!'}</span>
        <button class={`btn ${phase === 'over' ? 'primary' : ''}`} onClick={onAgain}>{phase === 'over' ? `▶ Again ${hold.secs} s` : '↻ Restart'}</button>
        <button class="btn ghost" onClick={onClose}>✕</button>
      </div>
      <div class="rest-next">{hold.name}{phase === 'over' && <span class="muted"> · tap Again for the other side</span>}</div>
    </div>
  );
}

function RestTimer({ rest, onChange }: { rest: Rest; onChange: (r: Rest | null) => void }) {
  const now = useNow(250);
  const buzzed = useRef(false);
  useEffect(() => { buzzed.current = false; }, [rest.endsAt]);
  const left = Math.ceil((rest.endsAt - now) / 1000);
  if (left <= 0 && !buzzed.current) {
    buzzed.current = true;
    restOver();
  }
  return (
    <div class={`rest ${left <= 0 ? 'over' : ''}`}>
      <div class="rest-bar" style={{ width: `${Math.max(0, Math.min(1, left / rest.total)) * 100}%` }} />
      <div class="rest-main">
        <span class="rest-time">{left > 0 ? <><small>Rest</small> {clock(left)}</> : `Go! +${clock(-left)}`}</span>
        <button class="btn" onClick={() => onChange({ ...rest, endsAt: rest.endsAt + 30000, total: rest.total + 30 })}>+30s</button>
        <button class="btn ghost" onClick={() => onChange(null)}>✕</button>
      </div>
    </div>
  );
}

function SyncBadge({ sync }: { sync: SyncState }) {
  if (sync.failed) return <small class="down" title={sync.lastError ?? ''}>⚠ {sync.failed} failed</small>;
  if (sync.pending) return <small class="muted">{sync.flushing ? 'saving…' : navigator.onLine ? `${sync.pending} to save` : `offline · ${sync.pending} waiting`}</small>;
  return <small class="up">✓ saved</small>;
}

/** Durations per phase (warm-up, main, 5×5, assistance) from completion timestamps. */
function phaseTimes(session: Session, items: Item[]): { label: string; secs: number }[] {
  const out = new Map<string, number>();
  for (const it of items) {
    const e = session.entries[it.id];
    if (!e || e.status === 'open' || !e.at) continue;
    const secs = (Date.parse(e.at) - Date.parse(previousCompletion(session, e.at, it.id))) / 1000;
    const label = it.type === 'round' ? 'Assistance'
      : `${liftName(it.liftRef)} ${it.row.kind === 'warmup' ? 'warm-up' : it.row.kind === 'supplemental' ? `${it.row.sets}×${it.row.reps}` : it.liftRef.sets.some((s) => s.cap != null) ? 'build + top set' : 'main + AMRAP'}`;
    out.set(label, (out.get(label) ?? 0) + secs);
  }
  return [...out].map(([label, secs]) => ({ label, secs }));
}

/** Total length of earlier logged workouts, from the session log's timing columns. */
function pastDurations(data: Bootstrap): { date: string; secs: number }[] {
  const byDate = new Map<string, number>();
  for (const row of data.history.log) {
    const date = String(row['session date'] ?? '').slice(0, 10);
    const secs = Number(row['secs since start']);
    if (date && secs > 0) byDate.set(date, Math.max(byDate.get(date) ?? 0, secs));
  }
  return [...byDate].map(([date, secs]) => ({ date, secs })).sort((a, b) => a.date.localeCompare(b.date));
}

const RPE_LABELS: Record<number, string> = {
  5: 'easy', 6: 'moderate', 7: 'hard, lots left', 8: 'hard', 9: 'very hard', 10: 'max',
};

function Summary({ data, session, items, day, sync, onClose }: {
  data: Bootstrap; session: Session; items: Item[]; day: Day; sync: SyncState; onClose: (rpe: number | null, note: string) => void;
}) {
  const [rpe, setRpe] = useState<number | null>(null);
  const [note, setNote] = useState('');
  const total = (Date.parse(session.finishedAt!) - Date.parse(effectiveStart(session))) / 1000;
  const setItems = items.filter((it): it is SetItem => it.type === 'set');
  const count = (s: string) => setItems.filter((it) => entryFor(it, session, day)?.status === s).length;
  const deviations = setItems.filter((it) => ['changed', 'skipped'].includes(entryFor(it, session, day)?.status ?? ''));
  const amraps = setItems.filter((it) => it.row.kind === 'amrap' && it.liftRef.key);
  const phases = phaseTimes(session, items);
  const maxPhase = Math.max(1, ...phases.map((p) => p.secs));
  const past = pastDurations(data).filter((p) => p.date !== session.date);
  const lastDuration = past[past.length - 1];
  const supp = setItems.filter((it) => it.row.kind === 'supplemental' && it.sub > 0 && session.entries[it.id]?.at)
    .map((it) => (Date.parse(session.entries[it.id].at) - Date.parse(previousCompletion(session, session.entries[it.id].at, it.id))) / 1000);
  const suppRow = setItems.find((it) => it.row.kind === 'supplemental')?.row;
  const avgSupp = supp.length ? supp.reduce((a, b) => a + b, 0) / supp.length : null;

  return (
    <main class="session">
      <h1>Workout done 🎉</h1>
      <div class="facts big-facts">
        <span>⏱ <b>{mins(total)}</b> min</span>
        <span>🏋 <b>{Math.round(tonnage(items, session)).toLocaleString()}</b> kg moved</span>
        <span>✓ {count('done')} · ✎ {count('changed')} · ⤼ {count('skipped')}</span>
        {session.hr && <span>♥ avg <b>{session.hr.avg}</b> · max <b>{session.hr.max}</b></span>}
        {session.practice ? <small class="practice-tag">PRACTICE · nothing is saved</small> : <SyncBadge sync={sync} />}
      </div>

      {amraps.map((it) => {
        const e = entryFor(it, session, day);
        const key = it.liftRef.key!;
        if (!e || e.status === 'skipped' || e.reps == null) return <p key={it.id} class="muted">{LIFT_LABEL[key]}: {it.row.cap != null ? 'top set' : 'AMRAP'} {e?.status === 'skipped' ? 'skipped' : 'not done'}</p>;
        const w = e.weight ?? it.row.weight;
        if (it.row.cap != null) return <p key={it.id}>{LIFT_LABEL[key]} top set: <b>{kg(w)} × {e.reps}</b></p>;
        const est = e1rm(w, e.reps);
        const list = liftHistory(data.history, key);
        const best = bestE1rm(list);
        const pr = repPrAt(list, w);
        const lastCycle = sameWeekIn(data.previous, session.week, key);
        return (
          <section class="card" key={it.id}>
            <h2>{LIFT_LABEL[key]}: {kg(w)} × {e.reps}</h2>
            <div class="facts">
              <span>e1RM <b>{kg1(est)}</b></span>
              {best && est > best.e1rm && <span class="badge gold">★ new e1RM PR (was {kg1(best.e1rm)})</span>}
              {pr && e.reps > pr.reps && <span class="badge">★ rep PR at {kg(w)} (was {pr.reps})</span>}
              {best && est <= best.e1rm && <span>{kg1(best.e1rm - est)} kg below best</span>}
              {lastCycle && (
                <span>last cycle: {kg(lastCycle.weight)} × {lastCycle.reps} ({(() => {
                  const d = est - e1rm(lastCycle.weight, lastCycle.reps);
                  return `${d >= 0 ? '+' : '−'}${kg1(Math.abs(d))} e1RM`;
                })()})</span>
              )}
            </div>
          </section>
        );
      })}

      <section class="card">
        <h2>Where the time went</h2>
        {phases.map((p) => (
          <div class="phase" key={p.label}>
            <span>{p.label}</span>
            <span class="phase-bar"><span style={{ width: `${(p.secs / maxPhase) * 100}%` }} /></span>
            <span class="muted">{clock(p.secs)}</span>
          </div>
        ))}
        <div class="facts">
          {avgSupp != null && <span>avg {suppRow?.sets}×{suppRow?.reps} set + rest <b>{clock(avgSupp)}</b></span>}
          {lastDuration && <span>last logged workout {mins(lastDuration.secs)} min</span>}
        </div>
      </section>

      {deviations.length > 0 && (
        <section class="card">
          <h2>Off plan</h2>
          {deviations.map((it) => {
            const e = entryFor(it, session, day)!;
            return (
              <div class="row" key={it.id}>
                <span>{liftName(it.liftRef)} {kg(it.row.weight)}×{it.row.reps}</span>
                <span class="muted">{e.status === 'skipped' ? 'skipped' : `${kg(e.weight ?? 0)}×${e.reps}`}{e.note ? ` · ${e.note}` : ''}</span>
              </div>
            );
          })}
        </section>
      )}
      {(session.extras?.length ?? 0) > 0 && (
        <section class="card">
          <h2>Extra</h2>
          {session.extras!.map((x) => (
            <div class="row" key={x.id}><span>{x.group === 'A' ? 'Assistance' : liftName(day.lifts[Number(x.group.slice(1)) - 1])} {x.label}</span><span class="muted">{kg(x.weight ?? 0)}×{x.reps}{x.note ? ` · ${x.note}` : ''}</span></div>
          ))}
        </section>
      )}

      <section class="card">
        <h2>How hard was it overall?</h2>
        <div class="rpe">
          {[5, 6, 7, 8, 9, 10].map((n) => (
            <button key={n} class={`rpe-btn ${rpe === n ? 'on' : ''}`} onClick={() => { tap(); setRpe(rpe === n ? null : n); }}>
              <b>{n}</b><small>{RPE_LABELS[n]}</small>
            </button>
          ))}
        </div>
        <input class="text-input" type="text" placeholder="How did it feel? sleep, energy, pain… (optional)" value={note} onInput={(e) => setNote(e.currentTarget.value)} />
      </section>
      <button class="btn primary wide" onClick={() => onClose(rpe, note)}>{rpe || note ? 'Save & close' : 'Close'}</button>
    </main>
  );
}

function useWakeLock(active: boolean) {
  useEffect(() => {
    if (!active || !('wakeLock' in navigator)) return;
    let lock: WakeLockSentinel | null = null;
    const get = () => navigator.wakeLock.request('screen').then((l) => { lock = l; }).catch(() => {});
    const onVis = () => { if (document.visibilityState === 'visible') void get(); };
    void get();
    document.addEventListener('visibilitychange', onVis);
    return () => { document.removeEventListener('visibilitychange', onVis); void lock?.release(); };
  }, [active]);
}
