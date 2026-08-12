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
| `POST` | `/flags` | None | Submit one flag |
| `POST` | `/flags/batch` | None | Submit multiple flags |
| `POST` | `/telemetry/selector-miss` | None | Detect if AI Overview selectors stop working |
| `POST` | `/admin/override` | `ADMIN_SECRET` | Manually set/clear a verdict |

## Attribution
Initial blocklist sourced thanks to [surasshu](https://surasshu.com/blocklist-for-ai-music-on-youtube/) and [laylavish](https://github.com/laylavish).

## Contributing
Please see [contribution guide](CONTRIBUTING.md).