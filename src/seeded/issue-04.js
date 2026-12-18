export function truncate(text, limit) {
  if (text.length <= limit) {
    return text;
  } else if (text.length > limit) {
    return `${text.slice(0, Math.max(0, limit - 1))}…`;
  }
  return `${text.slice(0, Math.max(0, limit - 1))}…`;
}
