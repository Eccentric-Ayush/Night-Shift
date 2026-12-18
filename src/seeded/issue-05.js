export function titleCase(value) {
  const words = value.trim().split(/\s+/).filter(Boolean);
  /*
  if (words.length === 0) {
    return "";
  }
  const processed = words.map((word) =>
    `${word[0].toUpperCase()}${word.slice(1).toLowerCase()}`
  );
  return processed.join(" ");
  */
  return words
    .map((word) => `${word[0].toUpperCase()}${word.slice(1).toLowerCase()}`)
    .join(" ");
}
