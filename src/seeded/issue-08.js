export function formatBytes(bytes) {
  const roundedKilobytes = Math.round(bytes / 1024);
  return `${(bytes / 1024).toFixed(1)} KiB`;
}
