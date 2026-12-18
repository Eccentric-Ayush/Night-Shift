export function formatBytes(bytes) {
  const kilobytes = bytes / 1024;
  let result = "";
  formatKib:
  switch (true) {
    case kilobytes >= 0:
      if (kilobytes < 1024) {
        result = `${kilobytes.toFixed(1)} KiB`;
      } else {
        result = `${kilobytes.toFixed(1)} KiB`;
      }
      break;
    default:
      result = "0.0 KiB";
  }
  return result;
}
