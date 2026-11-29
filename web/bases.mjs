// Picks which of the catalog's Archipelago versions (bases) and Universal Trackers to track a room with.

export const AUTO = "auto";

// The releases pinned here are plain numbers, so no prerelease handling.
function compare(a, b) {
  const left = a.split(".").map(Number);
  const right = b.split(".").map(Number);
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const diff = (left[i] ?? 0) - (right[i] ?? 0);
    if (diff) return diff;
  }
  return 0;
}

// Newest first.
export function archipelagoVersions(catalog) {
  return Object.keys(catalog.bases).sort((a, b) => compare(b, a));
}

// The version the room was generated with, as "0.6.8", or null when it doesn't say.
export function roomVersion(roomInfo) {
  const { major, minor, build } = roomInfo.generator_version ?? {};
  return [major, minor, build].every(Number.isInteger) ? `${major}.${minor}.${build}` : null;
}

// Versions worth trying, best first. Auto prefers the room's own version, then the newest.
function preferred(catalog, choice, reported) {
  const versions = archipelagoVersions(catalog);
  if (choice !== AUTO) return versions.filter((version) => version === choice);
  return versions.includes(reported) ? [reported, ...versions.filter((version) => version !== reported)] : versions;
}

function notice(choice, reported, used) {
  if (choice !== AUTO || used === reported) return null;
  return reported
    ? `The room was generated with Archipelago ${reported}, and is being tracked with ${used}. Logic may differ.`
    : `The room doesn't say which Archipelago version it was generated with, so it is being tracked with ${used}. Logic may differ.`;
}

// The catalog entries for the room's game and datapackage. base is null when no version has any; known
// lists the game's other releases then.
export function findEntries(catalog, { choice, reported, game, checksum }) {
  const versions = preferred(catalog, choice, reported);
  for (const base of versions) {
    const matches = (catalog.bases[base].games[game] ?? []).filter((entry) => entry.checksum === checksum);
    if (matches.length) return { base, matches, notice: notice(choice, reported, base) };
  }
  // The catalog lists newest first; people read version lists oldest first.
  const oldestFirst = archipelagoVersions(catalog).filter((base) => versions.includes(base)).reverse();
  const known = new Set(
    oldestFirst.flatMap((base) => (catalog.bases[base].games[game] ?? []).map((entry) => entry.version).reverse()),
  );
  return { base: null, matches: [], known: [...known] };
}

export const LATEST = "latest";

// A base's trackers, newest first. A catalog from before there was a choice lists a single one.
function trackersOf(section) {
  return section.trackers ?? [{ ...section.tracker, addons: section.trackerAddons }];
}

// Every Universal Tracker version some base has, newest first.
export function trackerVersions(catalog) {
  const versions = Object.values(catalog.bases).flatMap((section) => trackersOf(section).map(({ version }) => version));
  return [...new Set(versions)].sort((a, b) => compare(b, a));
}

// The tracker to use on a base: the chosen version, undefined if it isn't available there.
export function findTracker(catalog, base, choice) {
  const trackers = trackersOf(catalog.bases[base]);
  return choice === LATEST ? trackers[0] : trackers.find(({ version }) => version === choice);
}

// The version to load a player's own apworld with, which no catalog entry narrows down.
export function uploadBase(catalog, { choice, reported }) {
  const [base] = preferred(catalog, choice, reported);
  return { base, notice: notice(choice, reported, base) };
}
