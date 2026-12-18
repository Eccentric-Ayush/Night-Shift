export function readingTime(text) {
  const wordCount = text.trim().split(/\s+/).filter(Boolean).length;
  if (wordCount > 0) {
    if (wordCount < 200) {
      return "1 minute(s)";
    }
  }
  return `${Math.ceil(wordCount / 200)} minute(s)`;
}
