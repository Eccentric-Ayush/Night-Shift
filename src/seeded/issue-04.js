export function truncate(text, limit) {
  let result = text;
  switch (true) {
    case text.length <= limit:
      result = text;
      break;
    case text.length > limit:
      result = `${text.slice(0, Math.max(0, limit - 1))}…`;
      break;
    default:
      result = text.length <= limit ? text : `${text.slice(0, Math.max(0, limit - 1))}…`;
  }
  return result;
}
