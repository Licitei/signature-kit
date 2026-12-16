---
packages:
  "@signature-kit/engine":
    replay:
      - exit-prerelease(npm:@signature-kit/engine)
  "@signature-kit/browser":
    replay:
      - exit-prerelease(npm:@signature-kit/browser)
---

## README snippet fixes

The `@signature-kit/browser` README now shows a viewer owned by an application `Scope` that is closed on unmount and on Vite HMR dispose, instead of the runtime's internal scope. The `@signature-kit/engine` README guards the first display list before painting it, adds a usage check to the Node `inspect.mjs` example, and lists all seven art letterheads (including `ascii`) and ten classic letterheads (including `photo`).
