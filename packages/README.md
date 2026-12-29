# Packages are deep modules

Each folder here is one package: a lot of behaviour behind a small interface. Its public surface is its **entry points**,
the files at the package root. Everything in a subfolder is private.

```
packages/
  <name>/
    package.json   ← lists every entry point under "exports"
    index.ts       ← an entry point. Import it from outside as @pin/<name>.
    testing.ts     ← another entry point (@pin/<name>/testing). A package may expose several.
    lib/           ← implementation: hidden from outside, free to import each other.
    tests/         ← the package's tests and fixtures (a subfolder, so private).
```

`packages/example/` is a copy-me template: copy it to start a package, then delete it.

Import a package only through its entry points: `@pin/core`, `@pin/core/records`, `@pin/runtime-pi/testing`, never
`../packages/core/lib/…`. A new workspace package also goes into the root `package.json` `workspaces` list.

**No barrels.** Do not funnel a whole subtree through one `index.ts` that re-exports everything. Expose several small
entry points, each with a focused purpose, and keep the rest in `lib/`. Adding an entry point means adding a root file
and listing it in `exports`.

## The rules

`npm run lint:boundaries` (part of `npm run check` and CI) enforces four rules with dependency-cruiser
(`.dependency-cruiser.cjs`):

1. **Entry-point boundary.** Code outside a package (apps, scripts, tests, other packages) imports only that package's
   root files, never anything in its subfolders.
2. **Intra-package freedom.** A package's own files import each other freely.
3. **Tests through the entry points.** Files under `<name>/tests/` import entry points (their own or other packages')
   and their own `tests/` fixtures, but never any package's subfolder internals, not even their own. If a test needs a
   private function, test it through the behaviour of an entry point instead.
4. **No cycles.** No dependency cycles anywhere in the cruised code.

Packages are flat: one level under `packages/`. A package's internals may nest as deep as needed, but a package does not
contain another package.
