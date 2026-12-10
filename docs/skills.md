# Skills

`ShaulLavo/standards` ships portable engineering skills in `skills/` and pins unmodified upstream skills from `cursor/plugins` (`pstack/`) and `rewrite-rs/skills` (`skills/rust/`) in [`skills/sources.json`](../skills/sources.json).

Skills install from this repository into your agent home directory. They are not synced into consumer repositories.

## What ships here

### Original skills (`skills/`, MIT)

| Skill                                                             | Purpose                                                                                                                                                                                                                                             |
| ----------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`skills/standards/SKILL.md`](../skills/standards/SKILL.md)       | Creating repositories with `standards new`, adopting `@shaulavo/standards`, landing baselines through a data PR before a gate PR, reading gate failures and CI reports, running `standards merge`, and keeping product checks consumer-owned.       |
| [`skills/never-nester/SKILL.md`](../skills/never-nester/SKILL.md) | Nesting cap of three levels (including callbacks where linters reset depth), inversion and extraction refactors, no nested ternaries, no `else` after early return, and TypeScript array construction idioms that static lint rules do not enforce. |
| [`skills/design-doc/SKILL.md`](../skills/design-doc/SKILL.md)     | Short addendum to `architect` for major features and refactors: existing-code survey, explicit Threat Model and Non-Goals, off-the-shelf-first evaluation, prior art, cutover symmetry, and verification gates.                                     |

### Pinned upstream skills (`skills/sources.json`)

Unmodified upstream skills from `cursor/plugins` (`pstack/`, MIT, Lauren Tan) are pinned by full 40-character commit SHA in [`skills/sources.json`](../skills/sources.json) rather than copied into `skills/`. That covers `architect`, `arena`, `benchmark-checklist`, `blast-radius`, `bro`, `correct`, `create-verification-skill`, `figure-it-out`, `how`, `in-your-own-words`, `interrogate`, `ketchup`, `maintain-verification-skill`, `no-comments`, `no-prose`, `poteto-mode`, the 24 `principle-*` skills, `reflect`, `show-me-your-work`, `swarm`, `tdd`, `teach`, `technical-writing`, `typescript-best-practices`, `unslop`, and `why`.

Six Rust skills from `rewrite-rs/skills` (`skills/rust/`, BSD-3-Clause, rewrite.rs) are pinned the same way: `idiomatic-rust`, `ownership-not-clone`, `rust-errors`, `rust-performance`, `type-driven-design`, and `unsafe-rust`. Their text also points to upstream skills this repository does not pin (`rust-api-design`, `async-rust`, `rust-ffi`, `port-to-rust`, `port-from-c`, `port-from-cpp`). Each entry declares those in `externalSkills`, so it claims `loads` but not `runs` on any harness. The sibling scanner only matches "the `name` skill" phrasing and relative links, so plain `/name` pointers like these are declared by hand rather than discovered.

If a future skill requires a local adaptation over upstream, copy it into `skills/<name>/`, preserve the upstream `LICENSE`, set `"adapted": true` in `skills/sources.json`, and add `skills/<name>/PROVENANCE.md` naming the upstream 40-hex base commit and exact local diff.

## Installing

Install both local and pinned upstream skills in one command:

```sh
bunx @shaulavo/standards@<version> skills install --dest ~/.agents/skills
```

Pass `--upstream-dir <path>` to install upstream skills offline from an existing Git repository containing the pinned commit, `--manifest <path>` or `--skills-dir <dir>` to opt into a non-shipped manifest, and `--force` to replace existing owned skill directories in place without removing unrelated skills in the destination.

For Claude Code plugin discovery of the repository's published local skills, `.claude-plugin/plugin.json` and `.claude-plugin/marketplace.json` expose this root plugin via default `skills/` discovery.

## Harness capabilities and validation

Format compatibility and workflow execution are tracked separately in `skills/sources.json`:

- `harnesses.loads` lists the harnesses that can discover and read the skill (`claude-code`, `codex`, `cursor`, `antigravity`).
- `harnesses.runs` lists the harnesses where the skill's workflow executes end to end. Any harness listed in `loads` but not `runs` must state why in `unsupported.<harness>` (for example, named-agent definitions such as `comment-sicko` or `poteto-agent`, or `/loop` scheduling).

Run the validator locally or in CI:

```sh
standards skills validate
```

It validates `skills/sources.json`, checks strict Agent Skills frontmatter on every skill in `skills/`, verifies `.claude-plugin/` consistency, checks that every referenced sibling skill, named agent, and helper script is present or explicitly declared external, and requires `PROVENANCE.md` plus `LICENSE` on any adapted local skill. Pass `--upstream-dir <path>` or `--installed <dir>` to validate pinned upstream skills as well.
