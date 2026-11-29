// What each Archipelago version (a "base") sees of the index. Follows apwm's rules; see
// https://github.com/ionium-ap/Archipelago-lobby/blob/main/apwm/README.md#several-archipelago-versions
import { compareVersions } from "./semver.mjs";

const COMPARATOR = /^(>=|<=|>|<|=|\^|~)?\s*(\d+)\.(\d+)\.(\d+)$/;

// A Cargo-style requirement of comma-separated comparators. Partial versions and wildcards other than a
// lone "*" aren't supported, and throw rather than being misread.
export function matchesRequirement(requirement, version) {
  if (requirement.trim() === "*") return true;
  return requirement.split(",").every((part) => {
    const match = COMPARATOR.exec(part.trim());
    if (!match) throw new Error(`unsupported version requirement ${JSON.stringify(requirement)}`);
    const [, operator = "^", ...numbers] = match;
    const [major, minor, patch] = numbers.map(Number);
    const order = compareVersions(version, `${major}.${minor}.${patch}`);
    switch (operator) {
      case ">=": return order >= 0;
      case "<=": return order <= 0;
      case ">": return order > 0;
      case "<": return order < 0;
      case "=": return order === 0;
    }
    // Both allow changes below a fixed part: ~ fixes the minor version, ^ the leftmost nonzero number.
    let limit = `${major}.${minor + 1}.0`;
    if (operator === "^") {
      if (major) limit = `${major + 1}.0.0`;
      else if (!minor) limit = `0.0.${patch + 1}`;
    }
    return order >= 0 && compareVersions(version, limit) < 0;
  });
}

// The Archipelago versions the index describes. archipelago_version is always one of them.
export function indexBases(parsed) {
  return [...new Set([...parsed.bases, parsed.archipelago_version])];
}

function runsOn(release, base) {
  return (
    (!release.min_ap_version || compareVersions(release.min_ap_version, base) <= 0) &&
    (!release.max_ap_version || compareVersions(base, release.max_ap_version) <= 0)
  );
}

// The world for one base: whether the AP source provides it, and the origin ({ url } or { local }, or
// neither for default_url) of each index release that runs there. Null when the base doesn't have it.
export function worldForBase(world, base) {
  const matching = Object.entries(world.base ?? {}).filter(([requirement]) => matchesRequirement(requirement, base));
  if (matching.length > 1) {
    throw new Error(`several [base] tables apply to Archipelago ${base}: ${matching.map(([requirement]) => requirement).join(" and ")}`);
  }
  const override = matching[0]?.[1] ?? {};
  if (override.disabled ?? world.disabled) return null;
  const supported = Boolean(override.supported ?? world.supported);

  const constraints = world.releases ?? {};
  const releases = {};
  for (const [version, origin] of Object.entries(world.versions ?? {})) {
    if (!constraints[version] || runsOn(constraints[version], base)) releases[version] = origin;
  }
  for (const [version, release] of Object.entries(constraints)) {
    if (!runsOn(release, base)) continue;
    const { url, local } = release;
    // A release also listed in [versions] keeps its origin there unless this one names its own.
    if (url || local) releases[version] = url ? { url } : { local };
    else releases[version] ??= {};
  }
  // The AP source's copy takes the place of an index release with the same version.
  if (supported) delete releases[base];
  if (!supported && !Object.keys(releases).length) return null;
  return { supported, releases };
}
