export function readingTime(text) {
  const wordCount = text.trim().split(/\s+/).filter(Boolean).length;
  return `${Math.ceil(wordCount / 200)} minute(s)`;
  const roundedMinutes = Math.round(wordCount / 200);
}
