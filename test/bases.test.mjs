import assert from "node:assert/strict";
import { test } from "node:test";
import { AUTO, archipelagoVersions, findEntries, roomVersion, uploadBase } from "../web/bases.mjs";

const entry = (version, checksum) => ({ version, checksum });
const catalog = {
  bases: {
    "0.6.7": { games: { TUNIC: [entry("0.6.7", "old")], Shared: [entry("1.0.0", "same")], Legacy: [entry("2.0.0", "legacy")] } },
    "0.6.8": { games: { TUNIC: [entry("0.6.8", "new")], Shared: [entry("1.0.0", "same")] } },
    "0.6.10": { games: { Shared: [entry("1.0.0", "same")] } },
  },
};
const find = (options) => findEntries(catalog, { choice: AUTO, reported: null, ...options });

test("versions are newest first, compared as numbers", () => {
  assert.deepEqual(archipelagoVersions(catalog), ["0.6.10", "0.6.8", "0.6.7"]);
});

test("the room's version comes from generator_version", () => {
  assert.equal(roomVersion({ generator_version: { major: 0, minor: 6, build: 8, class: "Version" } }), "0.6.8");
  assert.equal(roomVersion({}), null);
  assert.equal(roomVersion({ generator_version: "0.6.8" }), null);
});

test("auto uses the room's version, without a notice", () => {
  const { base, matches, notice } = find({ reported: "0.6.7", game: "Shared", checksum: "same" });
  assert.equal(base, "0.6.7");
  assert.equal(matches.length, 1);
  assert.equal(notice, null);
});

test("auto falls back to a version that matches, with a notice", () => {
  const unsupported = find({ reported: "0.6.5", game: "Shared", checksum: "same" });
  assert.equal(unsupported.base, "0.6.10");
  assert.match(unsupported.notice, /generated with Archipelago 0\.6\.5, and is being tracked with 0\.6\.10/);
  const elsewhere = find({ reported: "0.6.8", game: "Legacy", checksum: "legacy" });
  assert.equal(elsewhere.base, "0.6.7");
  assert.match(elsewhere.notice, /0\.6\.8.*0\.6\.7/);
  assert.match(find({ game: "TUNIC", checksum: "old" }).notice, /doesn't say/);
});

test("an override uses only that version, without a notice", () => {
  const { base, notice } = find({ choice: "0.6.8", reported: "0.6.7", game: "Shared", checksum: "same" });
  assert.equal(base, "0.6.8");
  assert.equal(notice, null);
  const none = find({ choice: "0.6.8", reported: "0.6.7", game: "TUNIC", checksum: "old" });
  assert.equal(none.base, null);
  assert.deepEqual(none.known, ["0.6.8"]);
});

test("a game no version matches lists the releases it knows", () => {
  assert.deepEqual(find({ reported: "0.6.7", game: "TUNIC", checksum: "other" }).known, ["0.6.7", "0.6.8"]);
  assert.deepEqual(find({ game: "Unknown", checksum: "x" }).known, []);
});

test("a player's apworld loads with the room's version, the override, or the newest", () => {
  assert.deepEqual(uploadBase(catalog, { choice: AUTO, reported: "0.6.7" }), { base: "0.6.7", notice: null });
  assert.deepEqual(uploadBase(catalog, { choice: "0.6.8", reported: "0.6.7" }), { base: "0.6.8", notice: null });
  assert.equal(uploadBase(catalog, { choice: AUTO, reported: "0.6.5" }).base, "0.6.10");
});
