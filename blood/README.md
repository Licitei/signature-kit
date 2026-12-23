# Blood engines

Pilot of the Rust-to-Blood port: `flate`, `der` and `csv`, the WASM ABI they share, and the harness that
compares them with the Rust crates. Production still runs the Rust modules; nothing here is published.

The toolchain is pinned in `workspace.blood` (0.0.19). It needs clang 16 or later and `wasm-ld`.

| Path | Owns |
| --- | --- |
| `abi` | Result header, allocation, request reader, failure payload |
| `flate`, `der`, `csv` | One format each. No FFI, no knowledge of WASM |
| `modules/*` | One WASM module each: operation numbers and wire layout only |
| `modules/probe` | Fails on purpose, for the trap and memory experiments |
| `oracle` | The Rust crates behind the same ABI and operations |
| `harness` | Build, differential tests, ABI experiments, measurements |

```sh
blood check && blood lint && blood test    # in blood/
bun run blood:build                        # both engines, speed and size, same wasm-opt pass
bun run blood:test                         # differential tests, then traps and memory
bun run blood:bench
node blood/harness/differential.ts size 60000 7 der    # level, rounds, seed, module
```

These need Blood installed, so `bun run test` and `bun run check` do not run them.

## ABI

A module exports `memory`, `sk_alloc`, `sk_free` and `sk_call(operation, pointer, length)`, imports nothing, and
answers with one block: total length (`u32`), status (`u32`), payload. Status 1 carries stable codes as
length-prefixed texts, the ones the engine already maps. The host frees the block with its total length.

- **Traps.** A trap is `RuntimeError: unreachable`. The instance still answers afterwards, but what the call owned is
  lost (2,000 traps holding 100 KB each left 192 MiB) and the shadow stack pointer is not restored. Discard the
  instance, as `WasmHost` in `packages/engine` does.
- **Trap reason.** `__blood_last_trap_ptr` points to a record whose first `u32` is 1 for overflow, 4 for bounds, 7 for
  memory exhausted, 9 for a bad argument. Read it only after `WebAssembly.RuntimeError`: running out of JavaScript
  stack is a `RangeError` and leaves the previous record there.
- **Out of memory.** `sk_alloc` and the result block answer null. Growth of `Vec`, `Bytes` or `str` cannot fail softly:
  it traps with kind 7. Rust traps there too, without a reason. Bound output by an explicit limit.
- **Memory.** It never shrinks. Freed blocks are reused: 10,000 mixed calls end at the size of the first 2,500.

## Porting rules

**Order.** Look in `std`, then `pkg`, then port. Take what passes the differential test at an acceptable size, and
measure the size: `std` code can cost more than the package that uses it.

| Candidate | Result |
| --- | --- |
| `std.time` calendar, `std.utf16` surrogates, `std.bytes`, `adler32`, sort | Used |
| `std.compress.deflate` | Not used. Fast, but the module grows from 62 KB to 164 KB, a damaged stream loses what was decoded, and a cut stream that also passes the limit reports another error |
| `std.utf16.utf16_to_utf8_lossy` | Not used. 5 KB more than a loop over the surrogate helpers |
| `pkg/csv` | Not used. Blank lines, damaged quotes and delimiter detection behave differently |

**Types and errors**

- One `@derive(Copy, Eq, Show)` enum per package, with `.code()` for the stable text. Name the variants in `catch`;
  a catch-all needs a lower-case binder.
- Untrusted input returns an error and never traps. `v[i]`, slices, `+`, `-` and narrowing trap, so compare against
  what is left (`len > data.len() - at`), never against a sum that can overflow.
- Bound recursion on input depth (`der.MAX_DEPTH`).

**Views**

- A view returned by a cursor borrows the cursor. Keep positions as offsets in `Copy` structs and pass the source
  again: `element.content(src)`, `span.of(request)`.
- A function cannot return a view of a `match` payload. Use a struct with `Option<[u8]>` and an owned buffer.
- A struct holding a view cannot go through `Result.ok()`. Use `try { .. } catch { .. }`.

**Closures.** A function that calls itself from a closure it passes on is accepted by `blood check` and refused by
`blood build`. Use an `open` and `close` pair, as `der.Writer` does. A passing check is not a passing build.

**Speed**

- Copy cursor state to a local before a hot loop and write it back at the end. Pass scalars to `@cold` helpers: one
  `mut` argument to a function that is not inlined keeps the whole struct in memory. This took inflate from 0.55 to
  0.8 of Rust.
- Keep spare room in the output and check it once per symbol instead of growing per byte.
- Overflow checks stay on. `@overflow(wrap)` belongs only on small functions whose bounds the caller proved, and on
  hashes.
- Copy runs with `push_bytes`, `copy_within` or the `memcpy` binding in `abi`, not byte by byte.

- Blood emits SIMD128 by default; the Rust `flate`, `der` and `csv` do not. Without it (`BLOOD_CPU=-mno-simd128`) CSV parsing
  drops from twice the speed of Rust to about half, and the modules grow. A host without SIMD128 cannot load the default
  build.

**FFI**

- List each exported symbol in `ffi.symbols`, build by package name, and re-export `sk_alloc` and `sk_free` from every
  module: only the entry package's exports are kept.
- Only an export without `needs` can provide `std.Unsafe`. Helpers declare it.

**Tests.** Behaviour goes in `*_tests.blood` beside the package. Rust is the oracle in `harness/differential.ts`: same
bytes and same codes for repository fixtures, generated input and mutations, and any trap is a failure.

## What replaces the Rust safety net

Tried on these packages with 0.0.19, not taken from the documentation.

| Rust | Blood | Gap |
| --- | --- | --- |
| Borrow checker | `blood check` refused all 23 bad ownership programs and every attempt to hide one behind generics, traits, closures or containers | No accepted unsafe program was found, which is not a proof that none exists |
| `forbid(unsafe_code)` | `caps: []` in `package.blood`: such a package cannot provide `std.Unsafe` or declare FFI. Only `abi` and `modules/*` hold it | Nothing checks `std.Unsafe` code. `MutPtr.write_at` past its block wrote silently in a release WASM module |
| Bounds checks | On in release WASM: indexing, slices, wide loads and stores, fixed arrays and SIMD loads all trap with kind 4. Overflow traps too, which Rust release builds do not | A trap loses the instance |
| Kani | `der/exhaustive_tests.blood` runs whole input domains: 33 million inputs in five seconds. `pkg/verify` does the same for finite state machines | No symbolic prover. About four free bytes is the limit, so the Rust proofs over ten symbolic bytes have no equivalent |
| cargo-mutants | Nothing built in. A scripted sample is the substitute | No tool to maintain the score |
| libFuzzer | `blood test --fuzz 30s NAME` on the `*/fuzz_tests.blood` tests, guided by coverage | Runs only in the VM, at 70 to 5,000 inputs a second, and cannot be combined with `--guard`. It missed a planted fault behind four magic bytes |

`blood test` runs the fuzz tests on eight seeds. The differential harness is the high-volume check: it runs the release
WASM module on mutated input and counts any trap as a failure.

## Intentional differences from Rust

Each has a vector in `harness/differences.ts` with zlib as the judge. The harness fails if Blood stops agreeing with
zlib or Rust starts to.

| Difference | Standard | Rust |
| --- | --- | --- |
| A block of literals may define no distance code | RFC 1951 3.2.7 | Refused in the zlib and PDF modes |
| FDICT is refused | RFC 1950 2.2 | The dictionary identifier is decoded as data |
| A window above 32 KiB is refused | RFC 1950 2.2 | Accepted |

Test-only Rust helpers are not ported: `deflate_raw_best`, `unwrap_whole_line_quotes`, `cell_by_header`, `to_csv`.
