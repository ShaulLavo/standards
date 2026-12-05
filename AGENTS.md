# Working in this repository

- Run `bun run check` before every commit. It typechecks and runs the unit tests and every fixture case.
- Hand-written code is TypeScript. Keep nesting at three levels or fewer and avoid nested ternaries.
- Every gate fails closed: on a missing config, zero scanned inputs, or analyzer output it can't parse. Each of those paths needs a fixture case with its expected diagnostic.
- Never name a consumer repository in code, config or presets. Consumers own their exceptions.
