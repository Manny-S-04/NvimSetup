# pair rules. Global: ~/.pair/rules.md (all projects). Project extras: <repo>/.pair/rules.md.
# A section tagged like `## C# [cs]` only applies to files with those extensions; untagged sections apply to all.
# Keep each section short and concrete: a local model follows a handful of clear rules, not an essay.
# Check what a given file gets with: pair rules path/to/File.cs

## General
- Reuse functions and types that already exist instead of re-implementing their logic.
- Small, single-purpose functions; guard clauses over deep nesting.
- No magic numbers or strings: use or create named constants when a value means something.
- Never busy-wait or block. Browser loops use requestAnimationFrame; timing uses elapsed time, not sleeps.
- Don't add new public members, files or dependencies unless the prompt asks.

## Honest functions: the signature tells the whole truth
- Expected failures are part of the return type (a result type / Option / Result), never a hidden exception.
  Throw or panic only for programmer errors (a broken invariant, a bug).
- A value that can be missing is typed as optional/nullable, or comes from a TryX method.
- Inputs that can be invalid go through a factory that can say no (TryCreate / parse returning a result).
- No hidden dependencies: never read the clock, random numbers, environment or global state inside logic.
  Take the value, or a provider for it (e.g. TimeProvider), as a parameter or constructor dependency.
- No hidden side effects: a function named get/find/calculate/is/has must not write anything.
- No meaningless return values (e.g. returning 1 for "done").

## As pure as reasonably possible
- Decide in pure code, act at the edges: domain logic takes inputs and returns outputs; only the outer
  layer (repositories, handlers, main) talks to the database, filesystem, clock or network.
- Don't mutate arguments; return a new value. Prefer immutable data (readonly, records, const, let).

## Explicit types [cs ts tsx rs cpp cc hpp h go java kt swift]
- Use the type system as much as possible: declare the type of every variable whose value you use,
  so the type is visible where it is read. Nullability/optionality is always visible in the type.
- Implicit typing (var/auto/let without annotation) is fine only for resources you don't "use" as data
  (connections, commands, readers, locks, disposables) and for types that can't be written.
- Model domain values as types (Email, UserId, Money), not raw strings/ints.
- Switches over closed sets (enums, result types) handle every case explicitly; no catch-all default
  that hides a forgotten case.

## C# [cs]
- Explicit type on the left, target-typed on the right: `List<int> ids = [];`, `Dictionary<Guid, Account> byId = new();`,
  `object? id = await cmd.ExecuteScalarAsync();`, `foreach (Entry entry in entries)`.
- `var` only for `using`/`await using` resources and anonymous types:
  `await using var conn = await _dataSource.OpenConnectionAsync();` is fine.
- Never use the null-forgiving operator `!` to silence a nullable warning; handle the null.
- Classes are `sealed` unless designed for inheritance; data is `record`/`readonly record struct`; fields `readonly`.
- Constructor injection: assign each parameter to a `private readonly` field named `_camelCase`.
- async all the way: no .Result / .Wait(); pass CancellationToken through.
- An async method is `async` and returns its result directly (`return result;`). Never wrap the body in
  `Task.Run` to produce a Task; Task.Run is only for CPU-heavy work, never for I/O like database calls.
- Money is never double/float. Time is DateTimeOffset, from an injected TimeProvider.

## TypeScript [ts tsx]
- Explicit return types on every function; annotate variables unless the right side is a literal.
- No `any`: use `unknown` and narrow it. No non-null assertion `!`.
- `readonly` properties and `ReadonlyArray<T>` for data that shouldn't change; `const` over `let`.

## Rust [rs]
- Annotate let bindings whose type isn't obvious from the right side: `let ids: Vec<u32> = ...collect();`.
- Errors via `Result<T, E>` with a meaningful error type; no `unwrap()`/`expect()` outside tests and main.
- `let` over `let mut` unless mutation is needed; borrow (`&T`) rather than clone where possible.

## C++ [cpp cc hpp h]
- `auto` only for iterators, lambdas and types that are unwritable; otherwise spell the type.
- `std::optional<T>` for maybe-missing values, `std::expected<T, E>` (or a result type) for failures.
- `const` by default (variables, parameters by `const&`, member functions); RAII for every resource; no raw `new`/`delete`.
