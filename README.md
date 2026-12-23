# Block AI

Block AI is an open-source extension that flags and hides AI-generated content on YouTube.

- `extension/`  Chrome extension
- `worker/`  Cloudflare Worker and D1 backend for community flagging and verdicts

## API

The API is used by the extension to submit community flags and retrieve content verdicts.

Example to get verdict on a video: `https://block-ai-api.blockai.workers.dev/verdict?targetType=post&platform=youtube&nativeId=WmZHYZ_mZeg`

Response:
```json
{
  "status": "below_quorum",
  "source": "community",
  "flagCount": 2,
  "quorum": 3
}
```
For invalid video IDs, flagCount is treated as 0.

| Method | Path | Auth | Purpose |
|---|---|---|---|
| `GET` | `/verdict` | None | Get a target's current verdict |
| `POST` | `/verdicts` | None | Get up to 30 verdicts in one request |
| `POST` | `/flags` | None | Submit one flag |
| `POST` | `/flags/batch` | None | Submit multiple flags |
| `POST` | `/telemetry/selector-miss` | None | Detect if AI Overview selectors stop working |
| `POST` | `/admin/override` | `ADMIN_SECRET` | Manually set/clear a verdict |

## Privacy

- With "Generative AI on YT" on, the extension asks the backend which videos and creators on the YouTube pages you open are community-flagged. That sends their video IDs and channel IDs. Lookups aren't stored.
- Flagging (by you, or automatically when a video has YouTube's AI label) stores the video/channel ID, a reason, the time, a random ID the extension generates, and a keyed hash of your network address (the IPv4 address, or the /64 for IPv6). The hash is for counting distinct senders and rate limiting. The address itself isn't stored.
- Resolving an `@handle` to a channel loads that channel's page from YouTube, not from the backend.
- About 1 in 20 Google result pages where an AI Overview slips through report that it happened plus the page language. The search itself isn't sent.
- Settings, block lists and what you've un-blocked stay in your browser.

## Attribution
Initial blocklist sourced thanks to [surasshu](https://surasshu.com/blocklist-for-ai-music-on-youtube/) and [laylavish](https://github.com/laylavish).

## Contributing
Please see [contribution guide](CONTRIBUTING.md).