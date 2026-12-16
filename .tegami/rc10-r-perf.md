---
packages:
  "@signature-kit/engine":
    replay:
      - exit-prerelease(npm:@signature-kit/engine)
---

## Faster batch signing on a single worker

Each item in a batch costs less CPU in the signing worker. In Chromium, a batch of 200 two- and three-page documents went from about 1150 ms to about 980 ms, and a batch of 50 from about 283 ms to about 250 ms (median of 10 runs each).

- Signature stamps reuse their `Intl.DateTimeFormat` instances per time zone. Before, every prepared signature built two new formatters.
- Engine spans no longer capture a call-site stack trace. The `code.stacktrace` attribute is gone from exported engine spans, and span names, attributes and sanitized exits stay the same.
- Hot leaf helpers (batch item state changes, self-verification and the revision lookup) are `Effect.fnUntraced`, so they no longer capture a stack on every call.
- Batch ledger updates skip the byte-budget semaphore resize when retained bytes do not change, and a confirmed item skips its second locked in-flight release when nothing is left in flight.

Batch admission permits, release on failure or interruption, terminal states and the retry contract stay the same.
