// Decodes a user from JSON, checks it, and encodes a reply. It is the program of laze-es's README.
import { Arena } from "../../src/index.ts";
import { Decoder, encode } from "../../src/json.ts";
import { Rules } from "../../src/program.ts";
import { Reply, User } from "./gen/hello.ts";

const decoder = await Decoder.load();
const rules = new Rules(User);

// Kept between requests, to reuse their memory.
const arena = new Arena(); // the request and its reply
const work = new Arena(); // scratch space for the check and the encoder

export function greet(request: string): string {
  arena.reset();

  // Decode the JSON into the arena.
  const user = decoder.decode(User, request, arena);

  // Check the rules of the schema.
  for (const { path, message } of rules.check(work, user)) throw new Error(`${path}: ${message}`);

  // Build the reply. Allocate what a field points to, then set the field.
  const reply = arena.new(Reply);
  reply.greeting = arena.newString(`Hello, ${user.name}`);

  return new TextDecoder().decode(encode(work, reply));
}

console.log(greet('{"name": "Ada"}')); // {"greeting":"Hello, Ada"}
