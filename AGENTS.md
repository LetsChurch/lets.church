# Agent instructions

Personal, uncommitted instructions may live in `AGENTS.local.md` at the repo
root (gitignored; worktrunk copies it into new worktrees). If it exists, read
it and follow it; where it conflicts with this file, it wins.

@AGENTS.local.md

# Committing

Do not stage or commit changes unless the user explicitly asks.

# Pass CI's verify stage before calling a change done

Every change must pass what the `verify` stage of `.gitlab-ci.yml` runs, for
every part of the repo it touches. Run the same commands CI runs, and don't
report a change as done, or commit it, until they pass. If you can't run one,
say which and why.

- **Node packages** (`check` and `test` jobs): CI runs `pnpm -r run check`
  (oxfmt, oxlint and tsc in every package) and `pnpm -r run test`. Run
  `pnpm --filter <package> run check` and `run test` in each package you
  changed. When you change a package others depend on (`temporal`, `db`, `s3`,
  `opensearch`, `util`), a shared config (`.oxlintrc.json`, `.oxfmtrc.json`,
  `tsconfig.json`, `scripts/oxlint/`), or `pnpm-lock.yaml`, run
  `pnpm -r run check` and `pnpm -r run test` across the workspace. `pnpm -r`
  skips the workspace root, so for changes under `scripts/` also run the root's
  `pnpm run check`. The `test` job also runs a Postgres service (pgvector,
  same versions as dev) and applies the migrations to it, for tests that need a
  real database: they read `TEST_DATABASE_URL`, falling back to direnv's
  `HOST_DATABASE_URL` locally (today the two oracles in
  `packages/web/src/util/oidc/`). To run them the way CI
  does, start `pgvector/pgvector:1.0.0-pg19`, run
  `DATABASE_URL=… pnpm --filter @letschurch/db run db:migrate`, and set
  `TEST_DATABASE_URL`.
- **`services/transcribe`** (`check-python` and `test-python` jobs):
  `uvx ruff format --check services/transcribe`,
  `uvx ruff check services/transcribe`, the `ty` type check, and the tests.
  CI type-checks **without** torch and the other ML packages. A local `.venv`
  that has them hides errors CI reports (an `unused-ignore-comment` on a
  `ty: ignore` that only torch's types need), so run it the way CI does, in an
  environment of its own:
  `cd services/transcribe && UV_PROJECT_ENVIRONMENT="$(mktemp -d)/venv" uv run --locked --only-group dev --only-group typecheck ty check --config-file ty-ci.toml`.
  Tests: `uv run --no-project --with pytest --with hypothesis pytest`. Tests
  that need torch must `pytest.importorskip` it, because CI's test job doesn't
  install it.
- **`services/download`** (`test-go` job):
  `cd services/download && GOEXPERIMENT=jsonv2 go test ./...`.

CI installs from the lockfile (`pnpm install --frozen-lockfile`). If a check
fails locally because a dependency isn't installed, install it and run the
check again; don't count it as passed. Don't write off any local failure as
"just my environment" without confirming CI wouldn't hit it. When the `verify`
stage changes, update this section to match.

<!-- BEGIN @tanstack/oracles (template 4) -->

## Oracle tests

This repository tests its design with `@tanstack/oracles`. An oracle
captures the code's design as laws and enforces them against an independent
model. Work oracle first, production second.

**Who owns what.** The laws belong to the people who maintain this
repository: what the code promises, the authority for each promise, and its
limits. Propose a law, but do not adopt or change one without their
approval. The production code that the oracles own is yours. Whenever you
change it, do a good job, not a minimal or lazy one: the fast, small,
elegant version, as an optimizing compiler for the oracle would write it.
Anything that keeps every oracle passing is allowed, so a big refactor is
fine when it makes the code better; the oracle is the review. Keep it in
proportion to the task: improve the code the work touches, and when you see
a larger win elsewhere, offer it instead of turning the task into a long
optimization project.

**How the work goes.**

- **Probe first.** Before you propose anything, call the real code with
  small scripts and show what they print. Every law and every finding comes
  with a probe that can be rerun.
- **Propose the laws, then build only the approved ones.** Each law is a
  "For every …" sentence with where its promise is written: the docs, a
  test, or a maintainer's decision. A question nobody has decided is fine:
  state it as a limit.
- **Red first, like TDD, but the oracle goes red.** A bug becomes a law and
  a history that fail on the unchanged code. Then fix production at once,
  and show the run going green.
- **Never weaken or quarantine an oracle:** no skip, no `test.fails`, no
  loosened expectation, no switch that turns a check off.
- **Build the strongest model the laws need.** Compare every observable
  result they speak about. The model states the rule a user relies on,
  never the code's algorithm, even when the docs describe that algorithm.
  Give each law a calibration: a wrong answer the check must reject.
- **Run the oracles only through the gap check, never Vitest alone.** It
  prints each test file's result first, then each gap as it is judged, and
  ends with one `oracle-gaps: done` line. A run
  can take minutes: start it in the background with output to a log at a
  path of its own (never a fixed path under `/tmp`), and read the new lines
  every few seconds, acting on a failure first. Stop a
  run only by the process ID you recorded, never by name.
- **Green is not done.** A gap is a change to the owned code that no law
  notices. There are no equivalent mutants: never call one equivalent.
  Widen the histories or the check until the oracle sees it, and keep going
  until a bug or a design question turns up.
- **Report classes of bugs:** the rule broken, and the measured share of
  generated inputs that break it. Never call one minor.

**Skills.**

- To explore an area of the code (or the whole repository), find where an
  oracle would help, or propose a new one, read
  `packages/web/node_modules/@tanstack/oracles/skills/oracles-explore/SKILL.md` in full
  and follow it.
- Before you create or change an oracle, or change production code that an
  oracle owns, read `packages/web/node_modules/@tanstack/oracles/skills/oracles-design/SKILL.md`
  in full and follow it.
- Before you review oracle work, read
  `packages/web/node_modules/@tanstack/oracles/skills/oracles-review/SKILL.md` in full.
- Before you act on review findings, read
  `packages/web/node_modules/@tanstack/oracles/skills/oracles-evaluate-review/SKILL.md` in
  full.
- Lint: not available here (the oracle ESLint plugin needs typescript-eslint,
  which does not support TypeScript 7; the repository lints with oxlint, which
  does not run the plugin). oxlint and oxfmt still cover the oracle files.
- Typecheck each oracle file after you edit it (Vitest strips types without
  checking them): `pnpm --filter <package> run check:ts`.
- Oracle files: `packages/*/src/**/*.oracle.test.ts` (in `packages/web` and
  `packages/util`). Gap check, from the package directory:
  `pnpm exec oracle-gaps --package . --config vitest.oracle.config.ts --source <src/file.ts> --seed 20261221`
  (in `packages/util`, leave out `--config`); `pnpm run test:oracles` runs it
  for every owned file. The two OIDC oracles need a migrated Postgres
  (see the CI section above).

<!-- END @tanstack/oracles -->

# Security

`docs/security.md` is the canonical reference for our application-level
security **principles** and the shared helper that implements each one:
constrain untrusted input at the boundary, treat user-influenced outbound
requests as SSRF, encode output for its exact sink, derive authorization from the
authenticated principal (never trust client-supplied ids), keep secrets out of
logs, bound client-controlled quantities, and origin-validate redirects.

**Read it before, and keep it in sync when, you touch any of those areas.** Reuse
the canonical helper (`safeFetch`/`assertPublicUrl`, `escapeHtml`, `isSafeUrl`/
`safeHttpHref`, `canViewMedia`/`canViewMediaById`, `redactSensitive`,
`safeRedirect`) rather than hand-rolling a parallel check that can drift. The doc
ends with a contributor checklist — use it.

# Temporal imports in the web app (SSR bundling)

In `packages/web`, **never `import` a runtime _value_ from `@temporalio/client`
(or `@temporalio/common`).** Vite/Rollup "sees through" the package's CJS barrel
and emits a broken **extensionless** deep import into the SSR/Nitro bundle (e.g.
`@temporalio/common/lib/errors` instead of `…/errors.js`). Node's ESM loader
can't resolve it, so it throws `ERR_MODULE_NOT_FOUND` at runtime on **every**
route — including the readiness probe — which 500s the pod and wedges the
Kubernetes rollout. (temporalio/sdk-typescript#2098.)

- **Type-only is fine and required**: `import type { … } from '@temporalio/client'`.
- For runtime values (the `Client`, etc.) use the `createRequire` /
  `requireFromHere(...)` pattern in `packages/web/src/temporal/index.ts`, which
  keeps the package fully opaque to the bundler.
- **Don't `instanceof` Temporal error classes** (that needs a value import).
  Match by name instead, e.g. `err instanceof Error && err.name ===
  'WorkflowNotFoundError'` — Temporal sets `.name` via its
  `SymbolBasedInstanceOfError` decorator.
- This compiles and typechecks fine; it only fails in the **SSR build**. After
  touching anything that imports temporal modules, verify with
  `pnpm --filter @letschurch/web run build` (not just `check:ts`) and confirm no
  extensionless `@temporalio/*` import landed in `.output/server`.

# Adding or upgrading a server dependency (boot the built server)

Nitro bundles almost every server dependency of `packages/web` and
`packages/lets.bible` into `.output`, and some packages break when bundled.
Type checks, tests, the dev server and even `vite build` all still pass, while
the built server returns 500 on every route. CI's `boot-check` job starts each
built image and loads one page before deploying it, but it runs only after a
push to `kyrios`, and that page may never call the new package.

**After adding or upgrading a package that server code imports, directly or
through a workspace package, build that app, start it, and use it:**

1. `pnpm --filter <app> run build`, then
   `node scripts/ci/boot-check.mjs <web|letsbible>`, the same check CI runs. It
   needs no database or environment. When it names a setting the app now
   requires, add a made-up value to the script and the real one to production.
2. `pnpm --filter <app> run start` with the app's dev environment set, and
   request something that calls the new package. A page that loads shows the
   server starts, not that the package works.

Look through the package **and its transitive dependencies** (`pnpm why`, the
lockfile) for these signs that it won't survive bundling:

- **Import order matters:** a bare `import 'reflect-metadata'` or other
  polyfill, or decorators and dependency injection (`tsyringe`, `inversify`).
  Bundling can run the code that needs the polyfill first. This is how
  `@simplewebauthn/server` (through `@peculiar/x509`) broke.
- **Native code:** `.node` files, `node-gyp`, per-platform optional
  dependencies (`sharp`, `argon2`).
- **Files read or loaded at runtime:** `__dirname`, `import.meta.url`, worker
  threads, fonts, templates, dynamic `require`/`import`, `package.json`
  `imports` subpaths (`pino`, `html-minifier`, `@react-pdf/renderer`).

If the built server fails, add the package to `serverExternals` in
`packages/web/vite.config.ts` with a comment saying why, and declare it in web's
`package.json` if only a workspace package imports it. lets.bible has no such
list yet; copy web's `ssr.external` + `traceDeps` setup if it needs one. Don't
add packages to the list just in case.

# UI components & accessibility

Accessibility and solid foundations are a priority. Reach for **Base UI**
(`@base-ui-components/react`) for interactive primitives instead of hand-rolling
them — hand-built widgets almost always miss focus management, keyboard
navigation, dismissal, and ARIA roles/labels.

- Use Base UI for things like dialogs/modals, popovers, menus, selects, combobox/
  autocomplete, tooltips, tabs, switches, accordions, and toggle groups. Don't
  re-implement these from scratch (no ad-hoc `useState` open/close + absolute
  divs + manual outside-click backdrops).
- Base UI is headless/unstyled — style it with Tailwind, matching the package's
  design tokens. Follow the existing patterns: `packages/web/src/components/`
  (`lc-menu.tsx`, `avatar.tsx`, `search-bar.tsx` using `Autocomplete`) and
  `packages/lets.bible/src/components/`.
- Keep the accessibility Base UI gives you: real `combobox`/`listbox`/`menu`/
  `dialog` roles, keyboard operability, visible focus states, and labels. When
  wrapping a primitive, use its `render` prop to compose your element (e.g. a
  router `<Link>` or `<a>`) rather than nesting interactive elements.
- Only hand-roll a control when no Base UI primitive fits — and then still cover
  keyboard interaction, focus, and ARIA, and call out the gap.

# Search (OpenSearch)

When a single request needs to run **more than one** OpenSearch query, prefer
one **Multi Search** (`osMsearch`) call over several parallel `osSearch` calls —
whenever it's technically feasible. One round trip to the cluster is cheaper
than N (less connection/HTTP overhead, one set of shard fan-outs), and the
responses come back in a single, ordered array.

- This applies to `Promise.all([osSearch(...), osSearch(...)])`-style code:
  collapse it into `osMsearch([header, body, header, body, ...])` and read
  `response.responses[i]` per query.
- Existing patterns to follow: `packages/web/src/trpc/procedures/search.ts` and
  `church.ts` build their request bodies with the `msearch*` helpers in
  `@letschurch/opensearch` and parse with `MSearchResponseSchema`. lets.bible
  has its own `osMsearch` in `packages/lets.bible/src/search/client.ts`; build
  its request bodies in `packages/lets.bible/src/search`.
- A single query is just `osSearch`; `osMsearch` is only for batching 2+.
  Don't contort genuinely independent, conditionally-issued queries into one
  msearch if it hurts readability and they rarely co-occur — but the default,
  when you're already firing several searches together, is msearch.

# lets.bible — keep the testing plan current

`docs/letsbible-e2e-testing.md` is the living end-to-end test plan for
`packages/lets.bible`. **Any user-facing feature or behavior change you make to
lets.bible must update that plan in the same change** — it should never lag the
app.

When adding/changing a feature:

- Add a new **Suite** (or extend the closest existing one) with cases in the
  `Preconditions → Steps → Expected` format, using stable `LB-<area>-<n>` IDs
  (don't renumber existing IDs; append).
- Update **§1 Scope** (the in-scope bullet list) and, when something moves from
  mocked to real, the **Known mocked / not-implemented** section.
- Add a line to the **Quick regression checklist** for anything on a hot path.
- If setup changed (new seed/index step, new migration, new env, new account),
  update **§2 Environment & prerequisites** and the data-integrity preflight.

The plan and the actual tests must stay in lock-step, in **both** directions:

- **Implement a test → update the plan in the same change.** When you write or
  change an automated test (Playwright spec, Vitest, etc.) for lets.bible, find
  the matching `LB-<area>-<n>` case and reflect it — add the case if it's new,
  mark it as automated, and reference the spec file/test name so the plan shows
  what's covered by automation vs. still manual. If a test's behavior diverges
  from the plan, the plan is what's wrong — fix it.
- **No silent coverage drift.** Don't add a test without a corresponding plan
  case, and don't delete/rename a test without updating (not orphaning) its case.

Ground every Expected in real, observed behavior (verify in the browser /
Playwright first), not aspirations.

# Database migrations

Always generate migrations using the Drizzle tooling — never write migration SQL or edit `_journal.json` by hand:

```
just db-generate <name>
```

This runs `drizzle-kit generate` inside the container, which diffs the current schema against the last snapshot and produces both the SQL file and the updated snapshot in `packages/db/drizzle/meta/`. Hand-written migrations will desync the snapshot and break future generation.

To apply pending migrations:

```
just db-migrate
```

## Resolving migration conflicts during rebase

When two branches each add a migration at the same index (e.g. both add `0013`), do **not** hand-merge the SQL, snapshots, or `_journal.json`. Instead, keep the base branch's migrations and regenerate yours on top:

1. Rebase onto the base branch. Resolve any non-migration code conflicts (e.g. `schema.ts`, route files) normally — make sure the merged `schema.ts` contains **both** branches' schema changes.
2. For the conflicting migration artifacts, take the base branch's versions and discard your own:
   - `git checkout --ours packages/db/drizzle/meta/_journal.json packages/db/drizzle/meta/<NNNN>_snapshot.json` (during a rebase, `--ours` is the branch you're rebasing onto)
   - `git rm packages/db/drizzle/<NNNN>_<your-migration>.sql`
   - Stage the resolved files and finish the rebase (`git rebase --continue`).
3. Regenerate your migration so it diffs against the base branch's latest snapshot and gets the next free index:
   ```
   just db-generate <name>
   ```
   This produces a fresh `<NNNN+k>_<name>.sql`, its snapshot, and a new `_journal.json` entry.
4. Fold the regenerated artifacts back into your commit (`git add` the new SQL/snapshot/`_journal.json`, then `git commit --amend`) so the commit stays self-contained.
5. Verify the rewritten migration applies cleanly with `just db-migrate`.

The regenerated SQL should be an exact subset of your original migration (only your schema delta, nothing from the base branch). If it contains unexpected statements, the merged `schema.ts` is wrong.

# `@fontsource-variable/*` ambient declaration (revisit on toolchain bumps)

Both apps self-host fonts via bare side-effect imports (e.g.
`import '@fontsource-variable/hanken-grotesk'`). Those specifiers resolve through
the package `exports` map to a plain `index.css`, which vite/client's `*.css`
ambient module does **not** cover (it matches on the specifier string, so only
paths literally ending in `.css` qualify). TypeScript 5.x accepted this silently;
the 6.0 → 7.0 line (we're on `7.0.1-rc`) emits **TS2882** on each. Both
`packages/web/src/vite-env.d.ts` and `packages/lets.bible/src/vite-env.d.ts`
therefore carry a `declare module '@fontsource-variable/*';` shim.

**When bumping `typescript`, `vite`, or `@fontsource-variable/*`, check whether
this shim is still needed** — if the toolchain starts providing the declaration
(e.g. vite/client widens its glob, or fontsource ships `.d.ts`), delete the shim
rather than leave it masking a real resolution regression. To verify: temporarily
remove the `declare module` line and run `pnpm --filter @letschurch/web run
check:ts` and `pnpm --filter @letschurch/lets.bible run check:ts`. No TS2882 →
the shim is dead and can go. Errors return → keep it.

# Linting & formatting: oxc (oxlint + oxfmt), not Biome

We use **oxlint** (lint) + **oxfmt** (format) — Biome was removed. Full reference:
`docs/lint-format-oxc.md`. The essentials:

- Per package: `check:lint` (`oxlint`) and `check:fmt` (`oxfmt --check`) run
  alongside `check:ts`; `fix` = `oxfmt && oxlint --fix`. Both tools auto-discover
  the root `.oxlintrc.json` / `.oxfmtrc.json` by walking up from cwd. A change
  isn't "clean" until oxlint **and** oxfmt pass, not just `tsc`.
- **Suppress with `// oxlint-disable-next-line <plugin>/<rule> -- reason`** (e.g.
  `typescript/no-explicit-any`), never `biome-ignore`.
- Any oxlint config that sets `rules` **must also pin `plugins`**
  (`["typescript", "oxc"]`) — a config that omits `plugins` silently falls back to
  oxlint's defaults (unicorn/react on), resurfacing rules we don't enforce. See
  `packages/web/.oxlintrc.json`.
- Not enforced under oxc (documented gaps in the doc): jsx-a11y rules, CSS lint
  (`noImportantStyles`), `noUndeclaredDependencies`. Don't assume a11y/CSS lint
  coverage exists.

# Dev environment: shared infrastructure + worktrees

`docs/worktrees.md` is the reference. Postgres, OpenSearch, Temporal, Valkey,
Mailpit, imgproxy and the Traefik HTTPS router run once (`lc-infra`,
`docker-compose.infra.yml`); each checkout (the primary one, or any `git
worktree`) runs only its app containers (`docker-compose.yml`), isolated by
database name, OpenSearch index prefix, Temporal namespace and Valkey DB, all
derived from `LC_WT` in `.envrc`.

- **All stacks share one Docker network.** Never address an app container by
  its bare service name (`http://web:3000`): that can reach another checkout's
  container. Use the per-checkout alias `http://web.${LC_WT}.internal:3000`.
- **Never hardcode an index or search-pipeline name** (`'lc_media_v1'`,
  `'lets_bible_verses'`, …). Use the constants in
  `packages/opensearch/src/indices.ts` and
  `packages/lets.bible/src/search/client.ts`, which apply
  `OPENSEARCH_INDEX_PREFIX`.
- **Temporal clients and workers must pass `namespace: TEMPORAL_NAMESPACE`**
  (default `default`), like the existing workers do.
- In a worktree, `just wt-up` provisions and starts its stack and `just wt-down`
  deletes it. A worktree that only needs typecheck, lint, or tests doesn't need
  a stack.

## Keep only the data regular work needs

Regular work needs the primary checkout with its stack, and the worktrees that
still have open work. Each full worktree costs about 6 GB, plus its databases,
indices and Docker images, so don't leave finished ones behind.

- **Skip LFS files you won't use.** They add about 2 GB to every worktree. For
  one that needs no seed data or embeddings (and no `just wt-up`), run
  `GIT_LFS_SKIP_SMUDGE=1 git worktree add …`. If you need some later, run
  `git lfs pull --include '<path>'` there.
- **Remove a worktree once its branch is merged:** `wt remove <branch>`, or
  `just wt-down` in it and then `git worktree remove <path>`. Never delete the
  directory first: its databases, indices and Temporal namespace stay behind,
  and `wt-down` can no longer run from it.
- **Remove its images too.** `just wt-down` leaves them. List them with
  `docker images 'lc-<LC_WT>-*'` and delete them with `docker image rm`.
- **After removing worktrees, prune old LFS objects:**
  `git lfs prune --verify-remote`, which first checks that the remote has them.
- **Check before you delete.** The worktree must have no uncommitted changes or
  unmerged commits, and no other agent may be using it or its stack. Ask the
  user before removing one you didn't create, and never use `--force` to get
  past a refusal. Never run `just infra-prune` or `just reset` in the primary
  checkout to free space: they delete every checkout's data.
