# Releasing SignatureKit 2.0

SignatureKit 2.0 ships `@signature-kit/engine` and `@signature-kit/browser` from `main`.
Tegami (`scripts/tegami.mts`) owns versions, changelogs and publication, and
`release.yml` publishes only from `refs/heads/main`.

Steps marked **owner** change repository settings, npm, or published history and need the
repository owner.

## 1. Current state

- Both packages are on npm as release candidates. `scripts/tegami.mts` sets
  `prerelease: "rc"`, so each release goes to the `rc` dist-tag. The two packages have
  their own version numbers. Install with the tag: `npm install @signature-kit/engine@rc`.
- `latest` still points at `0.0.0-tegami-trusted-publish-setup`, the empty placeholder from
  the trusted publishing setup. An install without `@rc` gets that placeholder until a
  stable release moves `latest`.
- npm trusts `release.yml` in `Licitei/signature-kit` for both packages. There is no npm
  token in the repository.
- Pull requests do not run Checks: `checks.yml` runs only by hand and inside a release.
  Before merging, run `bun run build && bun run check && bun run test` and
  `bun run test:integration:browser` locally and get an independent review.
- 1.x lives on `release/1.x`, which starts at `614e69f9`. Its fixes land and publish there.

## 2. Prepare the version pull request

On a branch from `main`:

```sh
bun run release check-publish
bun run release version
```

`check-publish` exits with 1 when `.tegami/publish-lock.yaml` is already published, which is
what you want here. If it exits with 0, a release is still pending: publish it first,
because `release version` refuses to replace a pending lock.

`release version` consumes the changesets in `.tegami/`, updates the versions and
changelogs, and writes the new lock. Commit all of it, open a pull request, run the local
checks above, and merge it.

## 3. Publish from CI

Run the Release workflow on `main` (Actions → Release → Run workflow). It has no options
and no way to skip the checks:

1. `plan` runs `release check-publish` and `release publish --dry-run`, and stops the run
   when no lock is pending.
2. `validate` runs `checks.yml` on the released commit, performance tests included. Its
   build job restores no Actions cache (Bun, WASM, Rust or Nx) and runs no dependency
   install scripts, so the WASM comes from source. It seals the builds in
   `package-dist.tar` and reports the SHA-256 as a job output. The jobs that test the
   packages verify that SHA-256 and unpack the same archive. Every suite must succeed;
   only the Kani proofs may be skipped.
3. `publish` verifies and unpacks the same archive in a clean checkout and runs
   `release publish`. It is the only job with `id-token: write` and
   `contents: write`, and it builds and tests nothing.

If a job fails for a reason outside the code, use "Re-run failed jobs" within a day: the
sealed builds are kept that long. After that, start a new run.

npm trusts the workflow file name `release.yml`, so keep the publish job in that file.
Adding a GitHub `environment` to that job is only safe together with the npm settings: if
the trusted publisher names an environment, both must match.

Actions are pinned to commits, with the version in a comment. To update one, resolve the
tag in the action's own repository (`gh api repos/OWNER/REPO/commits/TAG --jq .sha`) and
change both.

A push or a dry run is not a release. Confirm on npm:

```sh
npm view @signature-kit/engine dist-tags
npm view @signature-kit/browser dist-tags
```

## 4. Go stable (owner)

Remove `prerelease` from both packages in `scripts/tegami.mts`, then prepare the version
pull request as in step 2. Tegami leaves the prerelease, replays the changesets marked
`exit-prerelease(...)`, and versions `2.0.0` for `latest`.

## 5. Add a package (owner)

npm configures trusted publishing only for packages that already exist. For a new package,
Tegami's `npm pretrust` publishes an empty placeholder and runs `npm trust github` for
`Licitei/signature-kit` and `release.yml`. It needs the pending lock from step 2 and an npm
login with publish rights on the `@signature-kit` scope:

```sh
npm login
bun run release npm pretrust --dry-run
bun run release npm pretrust
```

Check that the package lists `release.yml` under trusted publishers on npmjs.com.

## 6. Deprecate the 1.x packages (owner)

After stable 2.0 is on `latest`, point 1.x users at the new packages. On 2026-12-07 the scope had
these 1.x packages on npm, all published from the 1.x workspace at `614e69f9`:

| Replaced by `@signature-kit/engine` | Replaced by `@signature-kit/browser` | No 2.0 replacement yet |
| --- | --- | --- |
| `pdf-core` 0.4.0, `pdf` 0.7.0, `core` 0.2.0, `a1` 0.5.0, `certificates` 0.4.0, `signatures` 0.4.0, `cms` 0.3.0, `asn1` 0.2.4, `crypto` 0.3.0, `iti` 0.3.0 | `react` 0.2.0 | `xml` 0.3.0, `http` 0.2.0, `i18n` 0.1.3, `assinafy`, `clicksign`, `documenso`, `docuseal`, `zapsign` (0.5.0) |

Keep `@signature-kit/xml` available until the engine supports the full XML-DSig signing workflow.

External providers are rebuilt on 2.0 contracts later (see the architecture), so the
provider packages should only be deprecated once their replacement exists, or with a
message that says 1.x stays on `release/1.x`. The unscoped `signature-kit` package on npm
belongs to another project; do not touch it.

```sh
for name in pdf-core pdf core a1 certificates signatures cms asn1 crypto iti; do
  npm deprecate "@signature-kit/$name@*" "Replaced by @signature-kit/engine 2.0. 1.x fixes ship from release/1.x."
done
npm deprecate "@signature-kit/react@*" "Replaced by @signature-kit/browser 2.0. 1.x fixes ship from release/1.x."
```

Deprecation is reversible (`npm deprecate <pkg> ""`); unpublishing is not, so do not
unpublish.
