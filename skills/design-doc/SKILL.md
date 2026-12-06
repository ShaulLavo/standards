---
name: design-doc
description: Write a concise architectural design document before any major feature, refactor, backend swap, or architecture change. Covers existing code, explicit threat model and non-goals, off-the-shelf-first evaluation, prior art, ownership boundaries, deletions, PR slices, and verification gates. Pairs with the architect skill for code-level shape exploration.
license: MIT
---

# Design doc

Write a short architectural design document before implementing a major feature, refactor, backend swap, or cross-cutting architecture change. Sketch two alternative code-level shapes directly (or optionally pair with the **architect** skill on Cursor) for types, signatures, and module boundaries, and use this skill for the surrounding architectural contract.

## Required sections

Keep each section concrete and grounded in real files, commands, and measurements. Never prose-compile internal helper functions or struct layouts that belong in code and tests.

1. **Existing code.** Read the current implementation first and cite exact files and responsibilities. Do not design features on top of a broken subsystem slated for replacement; simplify or replace the foundation first.
2. **Threat model and non-goals.** List the concrete failure modes the design defends against, then state explicit **Non-goals**. Reviewers may not demand machinery for failures placed out of scope.
3. **Off-the-shelf first and prior art.** Default to off-the-shelf libraries, tools, and containers for everything non-core. Build from scratch only for a product's core differentiator or with concrete proof why no existing library fits. Survey at least two existing open-source projects that solved a similar problem and state what you borrow and what you deliberately do differently.
4. **Ownership boundaries and data model.** Name one owner per piece of state, config, or version pin. Avoid blind drop-in swaps and duplicate parallel pipelines.
5. **Deletions and cutover symmetry.** List every file, script, flag, and compatibility branch the change deletes. Verify both halves of each cutover so no writer lacks a reader, no reader lacks a writer, and every deleted invariant moves into an automated check before deletion.
6. **PR slices and verification gates.** Split delivery into small, independently verifiable pull requests. For each slice, state the exact tests, negative controls, or before/after measurements that prove it done.

## Guardrails

- Skip a full design document for local bug fixes or changes contained within one or two files; sketch the shape directly (or use **architect** on Cursor) and implement.
- Separate reproduced facts (commands and outputs already run) from open questions (hypotheses still needing a probe, each assigned to the slice that proves it).
- Keep public design docs focused on code, architecture, and verification. Leave out internal workflow chatter or private repository names when the document is public.
