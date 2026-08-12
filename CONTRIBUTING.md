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
After the initial setup, changes and deployments can be made with:
```bash
npx wrangler deploy
```
When prompted for `ADMIN_SECRET`, make up your own secret key.