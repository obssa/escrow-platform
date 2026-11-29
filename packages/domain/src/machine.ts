import { err, ok, type Result } from "./result.js";

/**
 * A small table-driven state machine.
 *
 * Each machine is a list of allowed moves: from a state, on an event, to a state, by given actors.
 * A move that is not in the table is rejected. There is no other way to change state.
 */

/** Who can trigger a move. "system" covers timers, provider callbacks and rules; "operator" is back-office staff. */
export type Actor = "buyer" | "seller" | "system" | "operator";

export interface Transition<S extends string, E extends string> {
  readonly from: S;
  readonly event: E;
  readonly to: S;
  readonly actors: readonly Actor[];
}

export interface Machine<S extends string, E extends string> {
  readonly name: string;
  readonly states: readonly S[];
  readonly initial: S;
  /** States with no way out. Money and deals never move again after these. */
  readonly terminal: readonly S[];
  readonly transitions: readonly Transition<S, E>[];
}

export type TransitionError =
  | { readonly code: "NOT_ALLOWED"; readonly machine: string; readonly state: string; readonly event: string }
  | { readonly code: "WRONG_ACTOR"; readonly machine: string; readonly state: string; readonly event: string; readonly actor: Actor };

type Row<S extends string, E extends string> = readonly [from: S, event: E, to: S, actors: readonly Actor[]];

export function defineMachine<const S extends string, const E extends string>(spec: {
  readonly name: string;
  readonly states: readonly S[];
  readonly initial: NoInfer<S>;
  readonly terminal: readonly NoInfer<S>[];
  readonly rows: readonly Row<NoInfer<S>, E>[];
}): Machine<S, E> {
  return {
    name: spec.name,
    states: spec.states,
    initial: spec.initial,
    terminal: spec.terminal,
    transitions: spec.rows.map(([from, event, to, actors]) => ({ from, event, to, actors })),
  };
}

/** The next state, or the reason the move is refused. */
export function transition<S extends string, E extends string>(machine: Machine<S, E>, state: S, event: E, actor: Actor): Result<S, TransitionError> {
  const move = machine.transitions.find((t) => t.from === state && t.event === event);
  if (!move) return err({ code: "NOT_ALLOWED", machine: machine.name, state, event });
  if (!move.actors.includes(actor)) return err({ code: "WRONG_ACTOR", machine: machine.name, state, event, actor });
  return ok(move.to);
}

export function isTerminal<S extends string, E extends string>(machine: Machine<S, E>, state: S): boolean {
  return machine.terminal.includes(state);
}

/** Events that can happen in a state, optionally only those a given actor may trigger. */
export function eventsFrom<S extends string, E extends string>(machine: Machine<S, E>, state: S, actor?: Actor): E[] {
  return machine.transitions.filter((t) => t.from === state && (actor === undefined || t.actors.includes(actor))).map((t) => t.event);
}

/** Every state that can be reached from the start, optionally pretending some states do not exist. */
export function reachable<S extends string, E extends string>(machine: Machine<S, E>, without: readonly S[] = []): Set<S> {
  const seen = new Set<S>();
  if (without.includes(machine.initial)) return seen;
  const queue: S[] = [machine.initial];
  seen.add(machine.initial);
  for (let state = queue.shift(); state !== undefined; state = queue.shift()) {
    for (const t of machine.transitions) {
      if (t.from === state && !seen.has(t.to) && !without.includes(t.to)) {
        seen.add(t.to);
        queue.push(t.to);
      }
    }
  }
  return seen;
}

/** Design mistakes in a table. An empty list means the table is sound. Checked by tests for every machine. */
export function problems<S extends string, E extends string>(machine: Machine<S, E>): string[] {
  const found: string[] = [];
  const known = new Set<string>(machine.states);
  if (!known.has(machine.initial)) found.push(`initial state ${machine.initial} is not listed`);
  for (const s of machine.terminal) if (!known.has(s)) found.push(`terminal state ${s} is not listed`);

  const pairs = new Set<string>();
  for (const t of machine.transitions) {
    if (!known.has(t.from)) found.push(`unknown state ${t.from}`);
    if (!known.has(t.to)) found.push(`unknown state ${t.to}`);
    if (t.actors.length === 0) found.push(`${t.from} on ${t.event} has no actor`);
    if (machine.terminal.includes(t.from)) found.push(`terminal state ${t.from} has a way out on ${t.event}`);
    const key = `${t.from}|${t.event}`;
    if (pairs.has(key)) found.push(`${t.from} on ${t.event} is defined twice`);
    pairs.add(key);
  }

  const canReach = reachable(machine);
  for (const s of machine.states) {
    if (!canReach.has(s)) found.push(`state ${s} can never be reached`);
    const hasExit = machine.transitions.some((t) => t.from === s);
    if (!hasExit && !machine.terminal.includes(s)) found.push(`state ${s} is a dead end but is not marked terminal`);
  }
  return found;
}
