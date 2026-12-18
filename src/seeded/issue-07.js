export function readingTime(text) {
  const wordCount = text.trim().split(/\s+/).filter(Boolean).length;
  let result = "";
  calcTime:
  switch (true) {
    case wordCount > 0:
      if (wordCount < 200) {
        result = "1 minute(s)";
      } else {
        result = `${Math.ceil(wordCount / 200)} minute(s)`;
      }
      break;
    default:
      result = "0 minute(s)";
  }
  return result;
}
