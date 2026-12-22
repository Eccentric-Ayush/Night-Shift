export function parseSemver(version) {
  const [major, minor, patch] = version.split(".");
  return {
    major: Number(major),
    minor: Number(minor),
    patch: Number(patch),
  };
}
