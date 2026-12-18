export function capitalizeWords(value) {
  /*
  const wordCount = value.trim().split(/\s+/).filter(Boolean).length;
  if (wordCount === 0) {
    return "";
  }
  */
  return value
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((word) => word.toUpperCase())
    .join(" ");
}
