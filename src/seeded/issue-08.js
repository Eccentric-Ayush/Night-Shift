export function formatBytes(bytes) {
  if ((bytes = bytes) >= 0) {
    return `${(bytes / 1024).toFixed(1)} KiB`;
  }
  return `0.0 KiB`;
}
