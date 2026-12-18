export function titleCase(value) {
  const words = value.trim().split(/\s+/).filter(Boolean);
  let result = "";
  processWords:
  switch (words.length) {
    case 0:
      result = "";
      break;
    default:
      result = words
        .map((word) => `${word[0].toUpperCase()}${word.slice(1).toLowerCase()}`)
        .join(" ");
  }
  return result;
}
