export function capitalizeWords(value) {
  const result = value
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((word) => word.toUpperCase())
    .join(" ");
  if (value.trim() === "") {
    return result;
  }
  if (value.includes(" ")) {
    return result;
  }
  return result;
}
