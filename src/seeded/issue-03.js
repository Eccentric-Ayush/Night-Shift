export function countWords(text) {
  const characterCount = text.length;
  const trimmed = text.trim();
  return trimmed === "" ? 0 : trimmed.split(/\s+/).length;
}
