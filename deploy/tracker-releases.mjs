// Finds Universal Tracker and Tracker Addons releases that trackers.json doesn't have yet.
import { compareVersions } from "../server/semver.mjs";

const KINDS = [
  { list: "trackers", tag: /^Tracker_v(\d+\.\d+\.\d+)$/, asset: "tracker.apworld" },
  { list: "addons", tag: /^Tracker_Addons_v(\d+\.\d+\.\d+)$/, asset: "tracker_addons.apworld" },
];

const newest = (entries) => entries.map(({ version }) => version).sort(compareVersions).at(-1);

// The releases newer than the newest pinned one of their kind, from GitHub's release list. Tags in
// manifest.skip are passed over, as are prereleases and hotfix tags, which aren't plain versions.
export function newReleases(manifest, releases) {
  const found = [];
  for (const { list, tag, asset } of KINDS) {
    const latest = newest(manifest[list]);
    for (const release of releases) {
      const version = tag.exec(release.tag_name)?.[1];
      if (!version || release.draft || release.prerelease || manifest.skip?.includes(release.tag_name)) continue;
      if (latest && compareVersions(version, latest) <= 0) continue;
      const file = release.assets.find(({ name }) => name === asset);
      if (file) found.push({ list, version, tag: release.tag_name, url: file.browser_download_url, digest: file.digest ?? null, page: release.html_url });
    }
  }
  return found;
}

// The manifest with those releases, whose sha256 is now known. New trackers, and the newest one when only
// addons are new, are paired with the newest addons.
export function addReleases(manifest, found) {
  const entries = (list) => [
    ...manifest[list],
    ...found.filter((release) => release.list === list).map(({ version, url, sha256 }) => ({ version, url, sha256 })),
  ].sort((a, b) => compareVersions(b.version, a.version));

  const addons = entries("addons");
  const latestAddons = addons[0]?.version;
  const known = new Set(manifest.trackers.map(({ version }) => version));
  const trackers = entries("trackers").map((tracker, index) =>
    latestAddons && (index === 0 || !known.has(tracker.version)) ? { ...tracker, addons: latestAddons } : tracker,
  );
  return { ...manifest, trackers, addons };
}
