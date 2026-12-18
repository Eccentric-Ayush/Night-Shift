export function normalizeEmail(email) {
  const domain = email.split("@")[1];
  return email.trim().toLowerCase();
}
