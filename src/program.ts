/**
 * Runs compiled programs: the rules of values, and template sets.
 *
 * @module
 */
export { LoadError } from "./load.ts";
export { Check, CheckError, Rules, type Violation } from "./rules.ts";
export { CHUNK, Export, Instance, instantiate, RenderError, TemplateSet } from "./template.ts";
