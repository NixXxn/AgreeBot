# Esports trader pipeline

Keeps a live **top-50** list of successful Polymarket **esports** traders (CS2, LoL, Dota 2, Valorant, and the other titles on Gamma tag 64) using the [Gravia Data API](https://docs.gravia.trade/) for evaluation and [Polymarket Gamma](https://gamma-api.polymarket.com) for live market IDs.

Main defaults:

- Profile `cs2` (`TRADER_PIPELINE_PROFILE=cs2`) — this profile is all esports, not Counter-Strike only
- Any esports trade counts, including markets whose slug does not name the game when the condition id is on the esports tag
- Minimum position size **$30** (`TRADER_PIPELINE_MIN_POSITION_USD=30`)

Set `TRADER_PIPELINE_PROFILE=crypto_5m` only if you want the crypto up/down 5m pipeline instead.

## Isolation (does not slow AgreeBot)

`docker-compose.yml` runs **three services** on `bot-network`:

| Service | Role |
| --- | --- |
| `bot` | Copy / consensus / orders + Next.js dashboard |
| `mongodb` | Shared DB (traders, activities, curated list) |
| `pipeline` | Discovery + evaluation + list maintenance |

`pipeline` is the same Docker image with `AGREEBOT_ROLE=pipeline`. It shares Mongo (and can HTTP-reload the bot) but **never** shares the bot event loop.

## How it works

1. **Discover** — Gamma tag `64` (Esports) → live condition IDs. The WebSocket watches a rotating window of those markets (refreshed ~90s). Each refresh also reads recent Polymarket trades of at least $30 on the next batch of esports markets and adds those wallets. Wallets that keep failing the same gates back off (15m, 1h, 6h, 24h, then 7d) instead of being rechecked every cycle.
2. **Evaluate** (REST, rate-limited ≤60/min by default):
   - 30d category metrics → prefer esports PnL, ROI, win rate, volume
   - Recent activities → esports trades with notional ≥ `$MIN_POSITION_USD` for cadence / both-sides checks
3. **Maintain** — keep wallets that pass gates; rank by score; write top 50.
4. **Apply** (optional) — **merge** curated wallets into `runtime_settings.values.USER_ADDRESSES` (never wipe your manual list), sync Gravia webhook wallet filter, `POST` bot `/runtime/reload`.

   Manual traders stay. Only wallets previously applied by the pipeline can rotate out when they fail gates.

### Inclusion gates (CS2 profile)

- At least one esports trade in the lookback window with **position size ≥ $30**
- Does **not** BUY both outcomes in the same market

ROI, win rate, and trades-per-day are recorded for ranking when Gravia has a sports or esports category. They do not block inclusion. Those gates still apply when `TRADER_PIPELINE_PROFILE=crypto_5m`.

Failing / inactive wallets drop out; stronger new candidates replace them.

## Mongo collections

| Collection | Purpose |
| --- | --- |
| `pipeline_candidates` | Discovery hits + last evaluation |
| `pipeline_curated_traders` (`_id: cs2_esports_top`) | Current top list |
| `pipeline_status` | Health / last cycle stats |
| `runtime_settings` | Bot trader list when `TRADER_PIPELINE_AUTO_APPLY=true` |

## Run

### Local

```bash
# requires MONGO_URI + GRAVIA_API in .env
npm run pipeline
```

### docker compose (recommended — all three services)

```bash
# bot + mongodb + pipeline on one network
docker compose up -d --build

curl -s http://127.0.0.1:3000/health   # bot / dashboard
curl -s http://127.0.0.1:3002/health   # pipeline (profile=cs2)
curl -s http://127.0.0.1:3002/curated

docker compose logs -f pipeline
```

Pipeline-only (bot already running):

```bash
docker compose up -d --build pipeline
```

### Coolify

Prefer **Docker Compose** build pack with this repo’s `docker-compose.yml` so `bot`, `mongodb`, and `pipeline` deploy together (`BOT_RELOAD_URL=http://bot:3001/runtime/reload` is already set).

## Env knobs

| Variable | Default | Notes |
| --- | --- | --- |
| `TRADER_PIPELINE_PROFILE` | `cs2` | `cs2` (all esports) or `crypto_5m` |
| `TRADER_PIPELINE_MIN_POSITION_USD` | `30` | Ignore smaller fills when scoring activity |
| `TRADER_PIPELINE_ACTIVITY_DAYS` | `30` | Lookback for qualifying esports trades |
| `TRADER_PIPELINE_ESPORTS_TAG_ID` | `64` | Gamma Esports tag |
| `TRADER_PIPELINE_ENABLED` | `true` | Master switch |
| `TRADER_PIPELINE_AUTO_APPLY` | `true` | Merge into bot trader list |
| `PIPELINE_HEALTH_PORT` | `3002` | Compose publishes this |
| `GRAVIA_API` | — | Required for WS + REST evaluation |
