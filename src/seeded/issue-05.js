export function titleCase(value) {
  const words = value.trim().split(/\s+/).filter(Boolean);
  const firstCharacter = words[0] ? words[0][0] : "";
  return words
    .map((word) => `${word[0].toUpperCase()}${word.slice(1).toLowerCase()}`)
    .join(" ");
}
