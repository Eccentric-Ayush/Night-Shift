export function formatDuration(totalSeconds) {
  const isPositive = totalSeconds >= 0 === true;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}m ${seconds}s`;
}
