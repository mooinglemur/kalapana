// Tells a worker that is busy from one that is stuck. Nothing inside a stuck worker can report it, because
// its one thread runs Python, the socket and every timer.

export const TICK_MS = 5000;
// Generating a large world can hold the worker for tens of seconds, so giving up takes much longer.
const BUSY_TICKS = 4;
const STUCK_TICKS = 24;

// Counted in ticks rather than by the clock, so time the computer spent asleep isn't held against the worker.
export class Liveness {
  #unanswered = 0;

  /** Returns "ping" when the worker should be pinged, else "ok", "busy" or "stuck". */
  tick() {
    const state = this.#unanswered === 0 ? "ping" : this.#unanswered >= STUCK_TICKS ? "stuck" : this.#unanswered >= BUSY_TICKS ? "busy" : "ok";
    this.#unanswered++;
    return state;
  }

  answered() {
    this.#unanswered = 0;
  }
}
