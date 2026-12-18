export function normalizeEmail(email) {
  const isEmail = email.includes("@") === true;
  return email.trim().toLowerCase();
}
