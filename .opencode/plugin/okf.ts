/**
 * Local development wiring: opencode auto-loads .opencode/plugin/* in a project.
 * This thin file re-exports the real plugin from src/ so you can dogfood the plugin
 * in this very repo (which also contains the fixtures/sample-bundle).
 *
 * The default export must stay the object src/index.ts ships: opencode 2.x requires
 * `{ id, setup }` and opencode 1.x requires `{ id, server }` — neither accepts a bare
 * function default any more.
 */
export { default } from "../../src/index.js";
export { OkfPlugin } from "../../src/index.js";
