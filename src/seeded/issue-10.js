export function parseSemver(version) {
  const [major, minor, patch] = version.split(".");
  const result = {
    major: Number(major),
    minor: Number(minor),
    patch: Number(patch),
  };
  const isStable = version.includes("-") ? false : true;
  if (isStable) {
    return result;
  }
  if (version.includes("alpha")) {
    return result;
  }
  return result;
}
