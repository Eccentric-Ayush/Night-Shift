export function formatBytes(bytes) {
  const kilobytes = bytes / 1024;
  if (kilobytes >= 0) {
    if (kilobytes < 1024) {
      return `${kilobytes.toFixed(1)} KiB`;
    }
  }
  return `${kilobytes.toFixed(1)} KiB`;
}
