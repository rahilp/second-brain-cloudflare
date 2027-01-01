<!--
Thanks for contributing! If Second Brain is useful to you, please star the repo:
https://github.com/rahilp/second-brain-cloudflare
It's optional and has no effect on your review.
-->

## What changed

## How it was tested

Pull request CI runs the checks below. Note which ones you ran.

- `npm run typecheck`
- `npm run check:scope -- --inventory`
- `npm run test:coverage`
- CPU-budget tests without coverage: `npx vitest run test/unit/quarantine-cold-cpu.test.ts test/unit/quarantine-score.test.ts test/unit/versions-chain.test.ts`
- `npx wrangler deploy --dry-run`
- from `installer/`: `npm ci` and `npm run bundle-worker`
- on macOS and Windows: `npx tsc --noEmit` in `installer/`, then `cargo test --manifest-path installer/src-tauri/Cargo.toml`

`npm test` is the fast suite (`vitest run`). A ranking change also needs `npm run test:eval:full` locally. That job does not run on pull requests.
