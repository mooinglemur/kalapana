import assert from "node:assert/strict";
import { test } from "node:test";
import { addReleases, newReleases } from "../deploy/tracker-releases.mjs";

const pin = (version, addons) => ({ version, url: `https://example.com/${version}`, sha256: version, ...(addons && { addons }) });
const manifest = { trackers: [pin("0.3.9", "0.1.4"), pin("0.3.8", "0.1.4")], addons: [pin("0.1.4")] };

function release(tag, { prerelease = false, draft = false } = {}) {
  const name = tag.startsWith("Tracker_Addons") ? "tracker_addons.apworld" : "tracker.apworld";
  return {
    tag_name: tag, prerelease, draft, html_url: `https://example.com/${tag}`,
    assets: [{ name, browser_download_url: `https://example.com/${tag}/${name}`, digest: "sha256:abc" }],
  };
}

const tags = (releases, from = manifest) => newReleases(from, releases).map(({ tag }) => tag);
const add = (...found) => addReleases(manifest, newReleases(manifest, found.map((tag) => release(tag))).map((r) => ({ ...r, sha256: r.tag })));

test("only plain releases newer than the newest pinned one are new", () => {
  assert.deepEqual(
    tags([
      release("Tracker_v0.3.10"),
      release("Tracker_v0.3.9"),
      release("Tracker_v0.2.34"),
      release("Tracker_v0.4.0", { prerelease: true }),
      release("Tracker_v0.4.1", { draft: true }),
      release("Tracker_v0.4.2hotfix1"),
      release("Tracker_Addons_v0.1.4"),
      release("Tracker_Addons_v0.1.5"),
      release("OSRSM-v0.9.0"),
    ]),
    ["Tracker_v0.3.10", "Tracker_Addons_v0.1.5"],
  );
});

test("skipped tags and releases without the apworld aren't new", () => {
  assert.deepEqual(tags([release("Tracker_v0.3.10")], { ...manifest, skip: ["Tracker_v0.3.10"] }), []);
  assert.deepEqual(tags([{ ...release("Tracker_v0.3.10"), assets: [] }]), []);
});

test("a new tracker goes first, with the newest addons", () => {
  const { trackers, addons } = add("Tracker_v0.3.10", "Tracker_Addons_v0.1.5");
  assert.deepEqual(trackers.map(({ version, addons }) => [version, addons]), [["0.3.10", "0.1.5"], ["0.3.9", "0.1.4"], ["0.3.8", "0.1.4"]]);
  assert.deepEqual(addons.map(({ version }) => version), ["0.1.5", "0.1.4"]);
  assert.equal(trackers[0].sha256, "Tracker_v0.3.10");
});

test("new addons alone go to the newest tracker", () => {
  const { trackers } = add("Tracker_Addons_v0.1.5");
  assert.deepEqual(trackers.map(({ version, addons }) => [version, addons]), [["0.3.9", "0.1.5"], ["0.3.8", "0.1.4"]]);
});

test("the rest of the manifest is kept", () => {
  assert.deepEqual(addReleases({ ...manifest, skip: ["Tracker_v0.3.7"] }, []).skip, ["Tracker_v0.3.7"]);
});
