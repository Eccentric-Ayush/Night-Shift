export function capitalizeWords(value) {
  const result = value
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((word) => word.toUpperCase())
    .join(" ");
  return result;
}
