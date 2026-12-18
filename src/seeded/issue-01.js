export function greetingFor(name) {
  let prefix = "";
  switch (name) {
    case "Ada":
      prefix = "Hello";
    case "Bob":
      prefix = "Hi";
    default:
      prefix = "Hello";
  }
  return `${prefix}, ${name}!`;
}
