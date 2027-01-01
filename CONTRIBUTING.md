# Contributing

Participation in this project is covered by the [Code of Conduct](CODE_OF_CONDUCT.md).

## Setup

Pull request CI installs Node.js 22 and runs `npm ci --legacy-peer-deps` from the repository root. Use the same install locally:

```bash
npm ci --legacy-peer-deps
```

`npm run dev` starts the Worker locally. [Local Development](https://github.com/rahilp/second-brain-cloudflare/wiki/Local-Development) covers mixed local and remote Wrangler configuration. `npm run dev:local` runs the Worker and dashboard offline, with no Cloudflare account. The Local UX QA harness section in [README.md](README.md) describes that path.

The desktop app lives in [`installer/`](installer/). Its own [README](installer/README.md) lists the Rust toolchain and the `npm install --legacy-peer-deps` plus `installer/` install it uses. CI installs that package with `npm ci` from `installer/`.

## Tests and typecheck

```bash
npm test
npm run typecheck
```

`npm test` runs `vitest run`. The golden-set eval replays are not part of that command. Run `npm run test:eval:full` before merging a ranking change. CI does not run that job on pull requests; it runs only when someone starts the workflow by hand.

Every pull request also runs:

- `npm run check:scope -- --inventory`
- `npm run test:coverage`
- CPU-budget tests without coverage: `npx vitest run test/unit/quarantine-cold-cpu.test.ts test/unit/quarantine-score.test.ts test/unit/versions-chain.test.ts`
- `npx wrangler deploy --dry-run`
- the Worker smoke check, `npm run smoke`: builds the deploy bundle, runs it in workerd with a fresh local D1 and KV (Workers AI and Vectorize are stand-ins), and checks the MCP tools, the OAuth sign-in, the REST endpoints and every cron. No Cloudflare account is involved. On a pull request CI also runs it on the base branch and compares the answers; when the pull request changes no Worker code (`src/`, `db/`, `public/`, `wrangler.jsonc`), a changed answer fails the job, because it can only have come from a dependency change.
- from `installer/`: `npm ci` and `npm run bundle-worker`
- on macOS and Windows: `npx tsc --noEmit` in `installer/`, then `cargo test --manifest-path installer/src-tauri/Cargo.toml`

## What a useful change looks like

- One focused change. The pull request says what changed and which of the commands above you ran.
- `npm test` and `npm run typecheck` pass.
- A ranking change includes a local `npm run test:eval:full` run.
- A desktop change is checked with the installer bundle, `tsc`, and `cargo test` steps above.
- The diff does not include tokens, credentials, or private memory contents.

## Star the repo

If Second Brain is useful to you, please [star the repo](https://github.com/rahilp/second-brain-cloudflare). It helps other people find the project. It's optional, and it has no effect on whether your pull request gets reviewed or merged.

## Security

Report a vulnerability through [SECURITY.md](SECURITY.md). Do not open a public issue for it.
