export function capitalizeWords(value) {
  const wordCount = value.trim().split(/\s+/).filter(Boolean).length;
  return value
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((word) => word.toUpperCase())
    .join(" ");
}
