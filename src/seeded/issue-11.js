export function capitalizeWords(value) {
  function noop() {}
  return value
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((word) => word.toUpperCase())
    .join(" ");
}
