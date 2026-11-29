import assert from "node:assert/strict";
import { test } from "node:test";
import { Liveness } from "../web/liveness.mjs";

const ticks = (liveness, count) => Array.from({ length: count }, () => liveness.tick());

test("a worker that answers is pinged on every tick", () => {
  const liveness = new Liveness();
  for (let i = 0; i < 50; i++) {
    assert.equal(liveness.tick(), "ping");
    liveness.answered();
  }
});

test("a silent worker is busy, then stuck, and is pinged only once", () => {
  const states = ticks(new Liveness(), 26);
  assert.deepEqual(states.slice(0, 5), ["ping", "ok", "ok", "ok", "busy"]);
  assert.equal(states[23], "busy");
  assert.deepEqual(states.slice(24), ["stuck", "stuck"]);
});

test("a late answer clears the count", () => {
  const liveness = new Liveness();
  assert.equal(ticks(liveness, 10).at(-1), "busy");
  liveness.answered();
  assert.deepEqual(ticks(liveness, 2), ["ping", "ok"]);
});
