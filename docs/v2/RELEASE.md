# Releasing SignatureKit 2.0

SignatureKit 2.0 ships `@signature-kit/engine` and `@signature-kit/browser` from `main`.
`release.yml` publishes only from `refs/heads/main`, and the Tegami version PR targets
`main` (`scripts/tegami.mts`). Development happens on `v2`, so the first 2.0 release
starts by turning `v2` into `main`. Neither package exists on npm yet.

Each step below names who runs it. Steps marked **owner** change repository settings,
npm, or published history and need the repository owner.

## 1. Keep 1.x maintainable (owner)

`614e69f9` is the last `main` commit before the 2.0 cutover.

```sh
git fetch origin
git push origin 614e69f9:refs/heads/release/1.x
```

Protect `release/1.x` like `main`. 1.x fixes land there and publish from a copy of the
1.x release workflow on that branch.

## 2. Move `main` to `v2` (owner)

`v2` must contain `main`, so the move is a fast-forward:

```sh
git fetch origin
git merge-base --is-ancestor origin/main origin/v2
git push origin origin/v2:refs/heads/main
```

If the ancestor check fails, merge `main` into `v2` through a pull request first. Do not
force-push `main`.

Then require the `CI` check on `main` and `v2` in branch protection or a ruleset.

## 3. Decide alpha or stable (owner)

The repository disagrees with itself today:

- `scripts/tegami.mts` declares `prerelease: "alpha"` for both packages, and both
  manifests are at `2.0.0-alpha.1`.
- `.tegami/publish-lock.yaml` is a pending lock from November that publishes
  `2.0.0-alpha.1` under the `alpha` dist-tag. It only lists `engine-browser-layout.md`
  and none of the work merged since.
- `.tegami/engine-browser-layout.md` is a replay-only entry
  (`exit-prerelease(npm:@signature-kit/…)`). It was consumed by `2.0.0-alpha.1` and only
  comes back when the packages leave prerelease. Nothing in the repository leaves
  prerelease, so it never fires while the config keeps `prerelease: "alpha"`.

Pick one:

- **Alpha.** Keep `prerelease: "alpha"`. The feature changesets in `.tegami/` (`minor`)
  produce `2.0.0-alpha.2` on the `alpha` dist-tag. `latest` stays unset until stable.
- **Stable.** Remove `prerelease` from both packages in `scripts/tegami.mts`. Tegami
  exits prerelease, replays `engine-browser-layout.md`, and versions `2.0.0` on `latest`.

Either way the stale lock must go before versioning. `bun run release version` refuses
to replace a pending lock:

```sh
git rm .tegami/publish-lock.yaml
bun run release version
```

Commit the generated versions, changelogs and the new lock on a branch, open a pull
request, and let CI validate it. A push or a dry run is not a release.

## 4. First publication and trusted publishing (owner)

npm configures trusted publishing only for packages that already exist. Tegami's
`npm pretrust` publishes an empty placeholder (`0.0.0-tegami-trusted-publish-setup` on
the `temp` dist-tag) for each missing package and runs `npm trust github` for
`Licitei/signature-kit` and `release.yml`. It needs the lock from step 3 and an npm
login with publish rights on the `@signature-kit` scope:

```sh
npm login
bun run release npm pretrust --dry-run
bun run release npm pretrust
```

Check that both packages list `release.yml` under trusted publishers on npmjs.com.
Remove the `temp` dist-tag once the real version is out:
`npm dist-tag rm @signature-kit/engine temp` (same for browser).

## 5. Publish from CI

Run the Release workflow on `main` (Actions → Release → Run workflow). It has no options
and no way to skip the checks:

1. `plan` runs `release check-publish` and `release publish --dry-run`, and stops the run
   when no lock is pending.
2. `validate` runs `checks.yml` on the released commit, performance tests included. Its
   build job restores no Actions cache (Bun, WASM, Rust or Nx) and runs no dependency
   install scripts, so the WASM comes from source. The other jobs test those builds. The
   build job also seals them in `release-dist.tar` and reports the SHA-256 as a job output.
3. `publish` checks `release-dist.tar` against that SHA-256, unpacks it into a clean
   checkout and runs `release publish`. It is the only job with `id-token: write` and
   `contents: write`, and it builds and tests nothing.

If a job fails for a reason outside the code, use "Re-run failed jobs" within a day: the
sealed builds are kept that long. After that, start a new run.

npm trusts the workflow file name `release.yml`, so keep the publish job in that file.
Adding a GitHub `environment` to that job is only safe together with the npm settings: if
the trusted publisher names an environment, both must match.

Actions are pinned to commits, with the version in a comment. To update one, resolve the
tag in the action's own repository (`gh api repos/OWNER/REPO/commits/TAG --jq .sha`) and
change both.

Confirm on npm:

```sh
npm view @signature-kit/engine dist-tags
npm view @signature-kit/browser dist-tags
```

## 6. Deprecate the 1.x packages (owner)

After 2.0 is on npm, point 1.x users at the new packages. On 2026-12-07 the scope had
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
