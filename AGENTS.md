# Working in this repository

- Hand-written code is TypeScript. Keep nesting at three levels or fewer and avoid nested ternaries.
- Every gate fails closed: on a missing config, zero scanned inputs, or analyzer output it can't parse. Each of those paths needs a fixture case with its expected diagnostic.
- Never name a consumer repository in code, config or presets. Consumers own their exceptions.

## Verification map

- **Routine:** `bun run check` before every commit. It builds `dist/`, runs every gate on this repository, then the unit tests, every fixture case, the comparison corpus and the packaging tests.
- **Library verification:** this package's real user path is the packed tarball. `tests/packaging/` packs the built `dist/` once, runs `standards publint` on that tarball, installs it into clean Bun (isolated and hoisted) and npm consumers, and runs every gate there against competing tool versions. A change to packaging, `files`, `bin` or dependency resolution is verified there, not by running `src/` directly.
- **Verification skills:** there is no `verify-<app>` skill yet; the packaging tests are the procedure. Use `create-verification-skill` when a surface appears that those tests can't exercise, and `maintain-verification-skill` when a change alters what an existing verification procedure covers.

## Tests

Keep the smallest set of tests that tells correct behavior apart from a plausible wrong implementation. Every added test protects a named behavior, contract or reproduced regression; required fail-closed fixtures stay. Extend a focused existing test when it covers the same behavior, assert outcomes and stable contracts rather than mirroring the implementation, and weigh upkeep and runtime against the protection gained. There are no test-count or coverage targets.
