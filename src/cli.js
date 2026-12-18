import { greetingFor, slugify } from "./index.js";

const [command, value = ""] = process.argv.slice(2);
const commands = {
  greeting: greetingFor,
  slug: slugify,
};

if (!command) {
  console.log("Usage: npm start <greeting|slug> [value]");
} else if (!Object.hasOwn(commands, command)) {
  console.error(`Unknown command: ${command}`);
  process.exitCode = 1;
} else {
  console.log(commands[command](value));
}
