---
name: never-nester
description: Keep nesting depth at three levels or fewer, ban nested ternaries and else after early return, and apply clean TypeScript array construction idioms that linters cannot enforce. Use when writing, reviewing, or refactoring TypeScript or JavaScript code.
license: MIT
---

# Never nester

Limit every function to a maximum nesting depth of 3, never write nested ternaries, and never write `else` after an early return.

Every block-opening construct (`if`, `else`, `for`, `while`, `try`, `switch`, arrow function body, callback body) adds one depth level. A function body is depth 1, an `if` inside it is depth 2, and a loop inside that is depth 3. Never go to depth 4.

Note: Oxlint's `max-depth: 2` enforces this for statements inside one function, but restarts its count inside nested callbacks and arrow functions. Enforce depth across nested callbacks during authoring and review.

## Two denesting techniques

### 1. Inversion (early return)

Flip failure conditions into guard clauses at the top of a function so the happy path runs at depth 1. Inside loops, invert conditions to `continue`.

Before (depth 4):

```ts
function processUser(user: User | null): Result | null {
  if (user) {
    if (user.isActive) {
      if (user.hasPermission) {
        return doWork(user)
      }
    }
  }
  return null
}
```

After (depth 2):

```ts
function processUser(user: User | null): Result | null {
  if (!user) return null
  if (!user.isActive) return null
  if (!user.hasPermission) return null
  return doWork(user)
}
```

Loop inversion:

```ts
for (const item of items) {
  if (!item.isActive) continue
  if (item.value <= threshold) continue
  results.push(transform(item))
}
```

### 2. Extraction (pull into a helper)

When inversion still leaves depth 4, extract the inner block into a named function with one clear responsibility.

Before (depth 4):

```ts
function processAll(items: readonly Item[]): void {
  for (const item of items) {
    if (item.isValid) {
      for (const part of item.parts) {
        handle(part)
      }
    }
  }
}
```

After (depth 2 each):

```ts
function processAll(items: readonly Item[]): void {
  for (const item of items) {
    processItem(item)
  }
}

function processItem(item: Item): void {
  if (!item.isValid) return
  for (const part of item.parts) {
    handle(part)
  }
}
```

## Control-flow rules

1. **Max depth 3.** Count every block-opening construct, including nested callbacks.
2. **Invert first, extract second.** Flatten guards with `return` or `continue` before creating new helper functions.
3. **Group guard clauses at the top.** Keep validation guards together, followed by the main path.
4. **No `else` after an early return.** The branch after `return`, `throw`, or `continue` is already flat.
5. **No nested ternaries.** `a ? b : c ? d : e` is forbidden. Replace it with a small helper with early returns, a `switch`, or a lookup record. A single flat ternary (`cond ? a : b`) is fine.

```ts
function statusLabel(status: Status): string {
  if (status === 'done') return 'Done'
  if (status === 'error') return 'Failed'
  return 'Running'
}
```

## Array construction idioms

Apply these alongside the **typescript-best-practices** skill for patterns static lint rules do not catch:

- **Combine arrays with `concat`.** Write `first.concat(second, third)` instead of multi-spread array literals. Group literal items into array arguments when appending or prepending.
- **Map iterables in one pass.** Prefer `Array.from(iterable, mapper)` over `[...iterable].map(mapper)` or `Array.from(iterable).map(mapper)`. Take a snapshot first only when `mapper` can mutate or reenter `iterable`.
- **Sort or reverse without unnecessary copies.** Sort or reverse owned arrays in place when their prior order is no longer needed. Use `toSorted` or `toReversed` on borrowed ordinary arrays instead of `[...items].sort()` or `Array.from(items).reverse()`.
- **Use fresh array results directly.** `map`, `filter`, `flatMap`, `slice`, `concat`, `Array.from`, and `toSorted` already allocate a new array. Do not wrap them in `[...items.map(fn)]` or another spread.
- **Copy only for ownership or representation.** Copying a borrowed array before mutating it, or converting a `Set`, iterator, DOM collection, or typed array to an ordinary array, is valid when required. Preserve tuple types, sparse-array behavior, and evaluation order.
- **Widen internal read-only parameters to `readonly`.** Do not copy an array at a call site just to satisfy a mutable parameter type. Type heterogeneous `concat` results on the destination variable instead of adding casts or extra copies.
- **Document performance exceptions.** If a hot path justifies breaking one of these idioms, include a measurement and a brief comment at the call site.

```ts
const merged: Entry[] = first.concat(second, third)
const names = entries.map((entry) => entry.name)
const mapped = Array.from(idSet, (id) => id.trim())
```
