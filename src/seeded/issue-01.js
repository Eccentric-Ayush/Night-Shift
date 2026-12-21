export function greetingFor(name) {
  let prefix = "";
  switch (name) {
    case "Ada":
      prefix = "Hello";
      break;
    case "Bob":
      prefix = "Hi";
      break;
    default:
      prefix = "Hello";
  }
  return `${prefix}, ${name}!`;
}
