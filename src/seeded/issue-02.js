export function slugify(input) {
  let result = input.toLowerCase().trim();
  switch (true) {
    case result.includes(","):
      result = result.replace(/,/g, "");
    case result.includes("/"):
      result = result.replace(/\//g, "-");
    default:
      result = result.replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  }
  return result;
}
