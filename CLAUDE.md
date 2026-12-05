# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

@AGENTS.md

The line above imports the shared agent rules; Claude Code does not read
`AGENTS.md` on its own. This file adds only what is specific to this repository.
Current state, known defects and the production release: `docs/STATUS.md`.

## What this is

A web demo of PAdES PDF signing through the CryptoPro Browser Plugin or the
Rutoken Plugin. A Node.js/Express server serves a static UI and a JSON API;
Python workers (pyHanko, asn1crypto, gostcrypto) prepare PDFs and verify CMS.
Production runs behind Caddy (`deploy/`). UI text and public API error messages
are Russian.

## Commands

Toolchain: the newest Node release and the npm bundled with it (neither is
pinned, see Settled decisions), Python in the range given in
`docs/SUPPLY_CHAIN.md`, `openssl` (tests create
throwaway certificates and verify CMS) and `prlimit` at `PRLIMIT_PATH`
(`src/runtime/process-runner.js`; readiness fails without it).

```bash
./scripts/bootstrap-and-test.sh   # clean checkout: .venv (runtime + dev locks), npm ci, npm run verify
```

The script builds `.venv` with whatever `python3` is. If that is outside the
supported range, set up by hand with a supported interpreter:

```bash
python3.12 -m venv .venv
.venv/bin/python -m pip install --require-hashes \
  --requirement requirements.txt --requirement requirements-dev.txt
npm ci
```

The server and the tests spawn `python3` from `PATH`, and `npm run lint` runs
`ruff` from it, so `.venv/bin` must come first; otherwise the Python-backed
tests fail with `ModuleNotFoundError`.

```bash
export PATH="$PWD/.venv/bin:$PATH"
npm test                                   # all tests (node --test --test-concurrency=1)
node --test test/runtime-controls.test.js  # one file
node --test --test-name-pattern="operation queue" test/runtime-controls.test.js  # one test by name
npm run test:golden                        # golden PAdES corpus only (test/pades-golden.test.js)
npm run lint                               # Biome (JS) and Ruff (Python): lint + format check
npm run format                             # rewrite JS and Python in the enforced format
npm run verify                             # the CI gate: lint, fixtures, tests, npm audit, SBOM
node src/server.js                         # loopback, PORT/BASE_PATH as in src/server.js
./scripts/scan-secrets.sh                  # pinned gitleaks over the full git history
```

- No build step; `public/` is served as is. Run `npm run format` before
  committing: `verify` fails on unformatted JS or Python. Lint and format
  settings live in `biome.jsonc` and `ruff.toml`; the one-off reformatting
  commit is listed in `.git-blame-ignore-revs`.
- CI also runs `scripts/scan-secrets.sh` and `pip-audit` on both Python locks
  (steps in `.github/workflows/ci.yml`); `npm run verify` runs neither. The
  secret scan needs Linux x86_64 and a clone with full history; its pinning
  and false-positive handling are in `docs/SUPPLY_CHAIN.md`.
- CI also runs weekly on a `schedule` against the head of `main`, and the same
  checks run on demand (`workflow_dispatch`); neither deploys. A red run of
  either kind with no new commit means a new advisory or a drifted
  environment, a new Node or npm release included (CI installs the latest
  Node) — not a broken commit (`docs/SUPPLY_CHAIN.md`).
- The committed SBOM leaves out the npm version, but the `npm sbom` format
  itself depends on it: run `npm run sbom:generate` with the npm bundled with
  the latest Node, as CI does (or point `NPM_CLI` at that npm's
  `npm-cli.js`).
- `npm run fixtures:generate` rebuilds `test/fixtures/` deterministically, and
  `verify` fails if the output differs from the index (`git diff --exit-code --
  test/fixtures`). Stage edits there, `generate.py` included, before a local
  `verify`. A changed corpus is committed together with
  `test/fixtures/manifest.json`.
- Lock and SBOM updates: `docs/SUPPLY_CHAIN.md`. Browser vendor scripts:
  `docs/VENDOR_ASSETS.md`.

## Map of the code

### Two-phase PAdES flow

0. When the user picks a PDF, the browser uploads it → `POST /api/sign/document`:
   `validatePdfBuffer`, then `describePdfDocument`
   (`src/signing/document-facts.js`: page sizes, visible signature fields);
   the PDF is kept in the `documents` store (`createSessionStore` with
   `evictOldestPerOwner`, `src/server.js`). Each stamp change asks
   `POST /api/sign/preview`: the same `createPreparedPdf` as `prepare`,
   answered as the PDF itself, with no session.
1. The browser picks a certificate; the user confirms the document name, its
   SHA-256 and the certificate fingerprint, then enters the Rutoken PIN (the
   PIN comes before `prepare`, so the stamp time is the moment of signing;
   `signing-orchestrator.js`) → `POST /api/sign/prepare` with the
   `documentId` (or a `pdfBase64` for API callers) and the browser's
   `localTime` (`{signing.date}`/`{signing.time}` in the stamp templates,
   `build_signing_context` in `scripts/prepare-pyhanko.py`).
2. `prepare` (`src/routes/signing.js`): Ajv validation, then inside
   `OperationQueue.run`: `inspectCertificate` (stamp data come from the
   certificate, never from the client) → `validatePdfBuffer` (pdf-lib) →
   `stampConfiguration.toServer` → `createPreparedPdf`
   (`scripts/prepare-pyhanko.py`: incremental update, stamp, signature
   placeholder). The in-memory session keeps the exact `/ByteRange` bytes and
   the certificate SHA-256.
3. The browser signs `contentToSignBase64` as detached CAdES (CryptoPro
   `SignHash`, Rutoken `plugin.sign`) → `POST /api/sign/complete`.
4. `complete`: `normalize-cms.py` (canonical DER, GOST parameter fix-up) →
   `verify-cms.py verify` (messageDigest over the ByteRange bytes,
   signed-attributes signature, `signingCertificateV2`, certificate match) →
   `embedCmsSignature` → re-verification of **every** signature in the PDF →
   `results.save` → session `completed`. Which failures keep the session open
   for a retry is decided by `retryable` in the same route.

The response carries a `verification` object built by
`createVerificationResult`; `public/modules/preview-ui.js` rejects any other
shape.

### Backend (`src/`)

- `server.js` reads the service configuration from the environment (values
  clamped by `positiveInteger`) and wires dependencies; `bootstrap.js` reads
  the HTTP timeouts, and `runtime/process-runner.js` reads the worker limits
  and `NODE_ENV`. `application.js` is a
  listener-free Express factory: security headers and CSP, request IDs, abort
  signals, JSON-only POST, routes under `BASE_PATH`. `bootstrap.js` listens on
  loopback only, sets HTTP timeouts and runs periodic cleanup.
- Routers are factories `createXRouter(deps)` with explicit dependencies. Unit
  tests pass fakes (`test/route-boundaries.test.js`);
  `test/server-surface.test.js` starts the real `node src/server.js` on a
  random port.
- Python runs only through `runIsolatedProcess` (`src/runtime/process-runner.js`):
  async spawn in its own process group, minimal environment, `prlimit`
  (mandatory when `NODE_ENV=production`), bounded stdout/stderr, and the whole
  group is killed on timeout or abort. Data pass through private temp
  directories (0700/0600). `verify-cms.py` prints its JSON result to stdout and
  `{"ok": false, "code": ...}` to stderr on failure.
- Errors: throw `HttpError(status, code, publicMessage, details, reason)`.
  `createOperationError` maps queue, worker and storage errors to public codes;
  `sendSafeError` answers `{ok: false, code, message, requestId}`, plus
  `reason` (the verifier code, plain `[A-Z0-9_]` only) for failed CMS and
  certificate checks; `api-client.js` appends it to the error text. Paths,
  exceptions, PDF, CMS, PIN, tokens, DNs and fingerprints never reach
  responses, logs or metrics; a result path is logged as
  `/api/results/:capability`.
- Signed PDFs live only in `RESULTS_DIR` outside `public/` (the server refuses
  to start otherwise) and are served through capability tokens; only token
  SHA-256 hashes are stored on disk.
- Stamp config (`config/stamp-config.json`): `src/stamp/configuration.js` maps
  font paths to opaque IDs (`FONT_ID_PATTERN` in `src/http/validation.js`). The
  schemas there are strict (`additionalProperties: false`), so a new stamp
  field needs the schema, `scripts/prepare-pyhanko.py` (`DEFAULT_CONFIG` and
  rendering) and the stamp editor in `public/app.js` and
  `public/modules/stamp-config.js`.

### Frontend (`public/`)

- No bundler or framework: `index.html` loads `public/modules/*.js` as classic
  scripts in a fixed order, then `app.js`. Each module is an IIFE that
  publishes a frozen `window.PdfSigning*` object; `app.js` wires them together
  and owns the DOM and state.
- `test/frontend-modules.test.js` runs the modules in `node:vm` with a fake
  `window`, so a module must not touch the DOM at load time and takes its
  dependencies as factory arguments.
- The CSP forbids inline scripts and `on*=` attributes. The only exception is
  the two inline scripts injected by the Firefox build of the Rutoken
  extension, allowed by hash (`RUTOKEN_FIREFOX_EXTENSION_SCRIPT_HASHES` in
  `src/application.js`; update procedure in `docs/VENDOR_ASSETS.md`). Vendor
  scripts in `public/vendor/` are pinned by `SHA256SUMS` and by SHA-384 SRI in
  `CRYPTO_SCRIPTS` (`app.js`).
- One screen: four steps on the left (document, plugin, certificate, stamp),
  the viewer on the right. `app.js` uploads the PDF on selection, opens
  each step when the previous one is ready, lists certificates inline
  (`renderCertificateOption`, `certificates.js`) and asks the server for a
  stamped preview after every stamp change (`schedulePreview`, debounced,
  stale requests aborted). Errors are popups (`showError`); there is no
  status line. `dialogs.js` holds only the PIN and signing confirmation
  dialogs; `preview-ui.js` owns the viewer modes, the result popup and
  «Поделиться» (the signed file through `navigator.share`, prefetched).
- Stamp controls write into the same stamp config as the advanced editor
  behind the gear button: the colour, a position preset
  (`placement.js`; it never resizes the stamp) and the size in millimetres
  (`mmFromPoints`/`pointsFromMm` over `appearance.width`/`height` in points).
  `occupiedPresets` marks positions that would cover a signature field the
  upload reported; `firstFreePreset` preselects one.
- UI fonts (Inter woff2) are in `public/assets/fonts/ui/`, design icons in
  `public/assets/icons/`; the CSP allows fonts and images only from `self`.
- `public/spikes/` holds the CAdES-BES provider spike's runner and page
  panel. `app.js` loads them only for `?spike=cades-bes`
  (`startCadesBesSpikeOnRequest`); `test/cades-bes-spike.test.js` covers them
  together with the spike's analyzer.

### Pitfalls

- `test/ui-semantics.test.js`, `test/vendor-assets.test.js` and
  `test/deployment-pipeline.test.js` assert with regexes on source text: UI
  strings, element IDs, specific lines in `app.js`, the modules and
  `styles.css`, plus `ci.yml`, `scripts/deploy-production.sh` and the Caddy
  config. Renaming a string or moving code between files means updating these
  tests on purpose.
- The allowed runtime dependency set is asserted in `test/supply-chain.test.js`.
- A browser check without the real CryptoPro and Rutoken extensions does not
  exercise how they inject into the page. Verify a CSP change with the
  published extensions in both Chrome and Firefox: the Firefox Rutoken build
  injects inline scripts, the Chrome build does not (`docs/JOURNAL.md`).

### Other documents

- `docs/REMEDIATION_PLAN.md` — the July 2026 audit remediation plan, its
  invariants and its rollout history.
- `docs/CLOUD_PROVIDER_CHECK.md` — the procedure for checking the site with
  real CryptoPro and Rutoken browser stacks in a cloud container (CryptoPro
  test CA, a SoftHSM-based fake Rutoken) and what such a run does not prove.
- `docs/CADES_BES_PLAN.md` — the plan for a separate CAdES-BES
  attached/detached signing mode; its provider spike is in
  `spikes/001-cades-bes-provider-capability/` (browser part in
  `public/spikes/`).

## Invariants

- A PDF is only ever updated incrementally: existing signatures must stay valid.
- `/ByteRange` matches exactly the bytes handed to the crypto provider, and only
  a CMS the server has verified is embedded.
- The UI and the API never claim a qualified signature (see below).

## Settled decisions

- **No Node or npm pin; the project follows the newest Node and its npm.**
  Owner decision (2026-12-03): no `.node-version`, `engines` or
  `packageManager`; CI installs the latest Node and uses its npm, and the
  deploy tests the server's Node with the npm bundled with it. Nothing in the
  project flags a Node security release the server lacks: keeping that Node
  current is manual work on the shared host (`docs/SUPPLY_CHAIN.md`). The
  dependency locks stay pinned.
- **Failed CMS and certificate checks expose the verifier code.** Owner
  decision (2026-09-29): the `reason` field and the page show it, so a
  real-provider failure can be diagnosed from a screenshot without the
  service journal. Only the plain code format leaves the server; `details`
  stay in the log (`docs/JOURNAL.md`).
- **Rutoken also lists certificates without a category.** Owner decision
  (2026-10-03): after `CERT_CATEGORY_USER`, `enumerateCertificates` lists
  `CERT_CATEGORY_UNSPEC` certificates, marked in the selection dialog, so a
  certificate written to the token without a category is not invisible. The
  same validity and key-usage filters apply, and the key is checked after
  PIN, before signing (`docs/JOURNAL.md`).
- **The new design is rebuilt on the current stack.** Owner decision
  (2026-12-04): the Figma Make prototype (React, Tailwind) is a visual and
  UX reference only; no React, bundler or build step. The old UI is not
  kept; a rollback goes through git to commit `31be260`, the last release
  before it (no tag: the proxy refused the tag push, and the owner decided
  on 2026-12-05 to go without one). Plan:
  `docs/PLAN.md`, "Новый дизайн".
- **The PDF goes to the server as soon as it is chosen.** Owner decision
  (2026-12-04), reversing the 2026-09-29 one (`docs/PLAN.md`, P2-8): the
  server checks the PDF on selection and renders the stamp preview before
  signing, so the document is disclosed before the signing confirmation.
  No client PDF parser: page facts come from the server.
- **The stamp shows the browser's local time.** Owner decision (2026-12-04):
  the time on the stamp is the user's wall-clock time as the browser sends
  it; every other stamp value still comes from the certificate, never from
  the client.
- **The user places the stamp.** Owner decision (2026-12-04): the server
  reports facts (visible signature fields) and never picks a slot; the UI
  marks occupied positions and preselects the first free one, and guesses
  nothing when there are no facts.
- **`trust` and `qualified` stay `not_checked`.** The product boundary is
  integrity: chain, validity, revocation, key usage and a qualified-signature
  policy are not checked, so reporting more would be a false success
  (`docs/REMEDIATION_PLAN.md`, invariants and Definition of Done).
- **Loopback-only listener; metrics answer 404 from outside.** External access
  goes only through Caddy, which returns 404 for `health/metrics`: the metrics
  are for local monitoring (`README.md`, `deploy/mescheryakov.pro.caddy`).
- **One signing operation at a time.** The production host is single-core
  (`README.md`); see `SIGNING_CONCURRENCY` in `deploy/pdf-signing-demo.service`.
- **The stamp config is read-only over the API.** A public user must not change
  server configuration; personal changes stay in the browser (`README.md`,
  `docs/REMEDIATION_PLAN.md` PR-2).
- **Result links are reusable until expiry.** By the owner's decision, preview
  and download capabilities work repeatedly for the whole TTL; token hashes are
  stored beside the PDF, so a restart does not shorten it
  (`docs/REMEDIATION_PLAN.md`, "Follow-up lifecycle/UX").
- **A failed CMS check keeps the session; success consumes it.** The user can
  retry signing without preparing again, while replay after success is blocked
  (`docs/REMEDIATION_PLAN.md` §5.2).
- **Spike code stays out of the production adapters.** Provider calls are
  rewritten normally once the spike verdict is `VALIDATED`
  (`spikes/001-cades-bes-provider-capability/README.md`). By the owner's
  decision (2026-09-29) the spike runs from the production page behind
  `?spike=cades-bes`, because a developer-console run proved too hard for a
  manual check; the panel is removed after the verdict.
- **`requirements.constraints.txt` pins the transitive closure,** so CI and
  production Pythons resolve the same versions (see its header).
- **CI carries lint/format and secret-scanning gates.** By the owner's decision
  (2026-09-24), closing the gap against §10 of `docs/REMEDIATION_PLAN.md`. The
  tools are CI and developer dependencies only and never reach the server;
  their pins are in `docs/SUPPLY_CHAIN.md`.

## Departures from AGENTS.md

- **§7, vendor binaries in git: `public/vendor/*.js`.** The CSP allows no
  Internet script origins, so the browser loads the crypto adapters only from
  `public/vendor`; `docs/VENDOR_ASSETS.md` makes the reviewed, committed copy
  the release artifact, together with its checksum, provenance and SRI.
- **§7, vendor binaries in git: stamp fonts in `public/assets/fonts/stamp/`**
  (licenses in `LICENSES.md` there). They stay in the repository by the
  owner's decision (2026-09-24).
- **§7, vendor binaries in git: UI fonts in `public/assets/fonts/ui/`**
  (source, hashes and license in `LICENSES.md` there). The owner asked for
  the fonts to live in the project (2026-12-04, new design); the CSP
  allows no font origins but `self`.

## Version discipline

Releases are identified by the full commit SHA: the deploy builds
`releases/<sha>` with a `.release-revision` marker
(`scripts/deploy-production.sh`). CI and the deploy never read
`package.json#version`, but `sbom/node.cdx.json` records it, so changing it
needs `npm run sbom:generate`.

## Deployment

- **A push to `main` deploys to production** through CI (job
  `deploy-production` in `.github/workflows/ci.yml`) unless the head commit
  message contains `[skip deploy]`. Commits that do not change runtime (docs,
  spikes) carry `[skip deploy]`.
- `scripts/deploy-production.sh` runs on the server: it builds an immutable
  release, reruns the verify gate there with the production Python
  (`scripts/verify-release.sh`), smoke-tests a canary with
  `scripts/smoke-signing.js`, switches the `current` symlink atomically and
  rolls back on any later failure.
- Node on the server is installed by hand (`NODE_BIN` in
  `scripts/deploy-production.sh`). Before touching anything the deploy prints
  that Node's version; `scripts/verify-release.sh` then runs every test on it.
  A Node upgrade needs no commit (`docs/SUPPLY_CHAIN.md`).
- After a deploy, read the `deploy-production` job log (a successful run
  prints `deployed <sha>`), then check the public `health/ready` and the
  neighbouring site served by the same Caddy block
  (`deploy/mescheryakov.pro.caddy`).
- The deploy installs `deploy/pdf-signing-demo.service`; the Caddy files in
  `deploy/` are reference copies that CI never applies, so changing them is
  manual work on the shared host.
- `scripts/check-observability.js` is the checker behind the production monitor.

## What the owner reviews

Real signing with the CryptoPro and Rutoken plugins needs the owner's browser,
tokens and certificates; the provider tests (`test/frontend-modules.test.js`)
only exercise fakes. Vendor script updates require that check
(`docs/VENDOR_ASSETS.md`, update procedure step 5), and so does the CAdES-BES
provider spike (its README).
