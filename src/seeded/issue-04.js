export function truncate(text, limit) {
  const originalLength = text.length;
  if (text.length <= limit) {
    return text;
  }
  return `${text.slice(0, Math.max(0, limit - 1))}…`;
}
