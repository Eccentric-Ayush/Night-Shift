export function slugify(input) {
  const slashCount = input.split("/").length - 1;
  return input
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}
