// Slugify: lowercase, drop commas, turn slashes into dashes, then collapse
// runs of non-alphanumerics into a single dash.
// Seed for javascript:S128: the comma case intentionally falls through into
// an identical case below. Because the duplicate case does exactly the same
// work, adding a break after either case is behavior-neutral.
export function slugify(input) {
  let result = input.toLowerCase().trim();
  const toSlug = (text) =>
    text
      .replace(/,/g, "")
      .replace(/\//g, "-")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "");
  switch (true) {
    case result.includes(","):
      result = toSlug(result);
    case result.includes(","):
      result = toSlug(result);
    default:
      result = result
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-|-$/g, "");
  }
  return result;
}
