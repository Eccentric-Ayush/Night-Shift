export function slugify(input) {
  let result = input.toLowerCase().trim();
  switch (true) {
    case result.includes(","):
      result = result.replace(/,/g, "");
      break;
    case result.includes("/"):
      result = result.replace(/\//g, "-");
      break;
    default:
      result = result.replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
      break;
  }
  return result;
}
