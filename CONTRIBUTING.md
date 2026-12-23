# Contributing to Block AI

Thank you for taking the time to contribute to Block AI.

Issues and Pull Requests for fixes, improvements, new features, etc. are welcome. 

## Getting Started

Clone the repository and load the `extension/` directory as an unpacked extension in Chrome. Open `chrome://extensions`, enable Developer mode, and select Load unpacked.

We host the backend API (block-ai-api.blockai.workers.dev) by default, so no backend setup is required.

## Running Your Own Backend

If you do want to run your own backend, create a Cloudflare D1 database named `block-ai-db`, then:
```bash
cd worker
npx wrangler secret put ADMIN_SECRET                                                   
npx wrangler d1 execute block-ai-db --remote --file=data.sql                           
npx wrangler d1 execute block-ai-db --remote --file=migrations/0001_flagger_trust.sql  
npx wrangler d1 execute block-ai-db --remote --file=migrations/0002_dedupe_flags.sql   
npx wrangler d1 execute block-ai-db --remote --file=migrations/0003_active_flagger_index.sql
```
Then point everything at your own backend instead of ours:
- `worker/wrangler.toml`: set `database_id` to your own database's id (`npx wrangler d1 list` shows it).
- `extension/background.js`: set `BLOCKAI_API_BASE` to your worker's URL.
- `extension/manifest.json`: in `host_permissions`, replace `*://block-ai-api.blockai.workers.dev/*` with your worker's host.

After the initial setup, changes and deployments can be made with:
```bash
npx wrangler deploy
```
When prompted for `ADMIN_SECRET`, make up your own secret key.

## Tests

Run the tests from the repository root:
```bash
node --test
```
Needs Node 22.13 or newer, no install step. They use a fake browser and an in-memory database, so nothing touches YouTube or the real backend.