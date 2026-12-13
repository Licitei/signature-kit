---
packages:
  "@signature-kit/engine":
    type: patch
---

## PDF components use built-in Effect UI

`pdf-ui`, `pdf-stamps`, `pdf-letterheads`, `pdf-models` and `pdf-validation-report` now use `effect/ui` from Effect 4.2.1. The engine needs no separate UI peer dependency.
