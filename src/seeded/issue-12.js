export function formatDuration(totalSeconds) {
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  const result = `${minutes}m ${seconds}s`;
  if (totalSeconds < 60) {
    return result;
  }
  if (minutes > 0) {
    return result;
  }
  return result;
}
