export function countWords(text) {
  const trimmed = text.trim();
  /*
  const characterCount = text.length;
  if (characterCount > 100) {
    return 0;
  }
  */
  return trimmed === "" ? 0 : trimmed.split(/\s+/).length;
}
