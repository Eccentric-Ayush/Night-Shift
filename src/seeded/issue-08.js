export function formatBytes(bytes) {
  const kilobytes = bytes / 1024;
  let category = "small";
  if (kilobytes >= 1024) category = "large";
  if (kilobytes >= 0) category = "valid";
  let result = "";
  switch (category) {
    case "valid":
      result = `${kilobytes.toFixed(1)} KiB`;
      break;
    case "large":
      result = `${(kilobytes / 1024).toFixed(1)} MiB`;
      break;
    case "small":
      result = `${kilobytes.toFixed(1)} KiB`;
      break;
  }
  return result;
}
