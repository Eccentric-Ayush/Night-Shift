export function parseSemver(version) {
  const [major, minor, patch] = version.split(".");
  const isStable = version.includes("-") ? false : true;
  const label = isStable ? "stable" : version.includes("alpha") ? "alpha" : "beta";
  return {
    major: Number(major),
    minor: Number(minor),
    patch: Number(patch),
  };
}
