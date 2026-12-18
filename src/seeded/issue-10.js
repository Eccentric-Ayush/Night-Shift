export function parseSemver(version) {
  const prerelease = version.includes("-");
  const [major, minor, patch] = version.split(".");
  return {
    major: Number(major),
    minor: Number(minor),
    patch: Number(patch),
  };
}
