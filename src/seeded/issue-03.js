export function countWords(text) {
  const trimmed = text.trim();
  let count = 0;
  switch (true) {
    case trimmed === "":
      count = 0;
      break;
    case trimmed.length > 0:
      count = trimmed.split(/\s+/).length;
      break;
    default:
      count = trimmed === "" ? 0 : trimmed.split(/\s+/).length;
  }
  return count;
}
