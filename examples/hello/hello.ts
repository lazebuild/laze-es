// Decodes a user from JSON, checks it, and encodes a reply. It is the program of laze-es's README.
import { Arena } from "../../src/index.ts";
import { Decoder, encode } from "../../src/json.ts";
import { Rules } from "../../src/program.ts";
import { Reply, User } from "./gen/hello.ts";

const decoder = await Decoder.load();
const rules = new Rules(User);

// Kept between requests, to reuse their memory.
const input = new Arena();
const output = new Arena();
const work = new Arena();

export function greet(request: string): string {
  input.reset();
  output.reset();

  // Decode the JSON into an arena.
  const user = decoder.decode(User, request, input);

  // Check the rules of the schema.
  for (const { path, message } of rules.check(work, user)) throw new Error(`${path}: ${message}`);

  // Build the reply. Allocate what a field points to, then set the field.
  const reply = output.new(Reply);
  reply.greeting = output.newString(`Hello, ${user.name}`);

  return new TextDecoder().decode(encode(work, reply));
}

console.log(greet('{"name": "Ada"}')); // {"greeting":"Hello, Ada"}
