export function normalizeEmail(email) {
  let result = "";
  trimAndLower:
  switch (true) {
    case email.trim() !== "":
      result = email.trim().toLowerCase();
      break;
    default:
      result = "";
  }
  return result;
}
