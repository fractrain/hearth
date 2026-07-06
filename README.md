# 🔥 Hearth — an AI game master where memory is the mechanic

**Live app:** https://build-892d9a9abdfd606cb6b7bba8.emblem.build/pub/bad_theory_labs/hearth/

Hearth is an infinite, illustrated text-adventure run by an AI game master that **never forgets**. Built for the **Bad Theory Labs BTL Runtime Hackathon** — and it uses the runtime for *everything*: narration, game logic, and art.

---

## Why this is the best use of the BTL Runtime

The BTL Runtime's edge is **persistent memory + context efficiency**. Hearth is designed so that edge is *load-bearing* — the game literally cannot work without it:

- **Memory is the game mechanic.** Every character, place, item, and quest you encounter becomes living, editable memory. Progression is **memory-gated**: you can't get into the locked mill until you've actually found the key — the world remembers what you have and what you've done.
- **Efficiency is the plot.** A live **"Showdown"** panel races Hearth's real cost against a naive client that re-sends the entire story every turn. As the adventure grows, the naive cost balloons while Hearth stays flat — a full campaign comes in **~40–90% cheaper**. The savings peak exactly at the victory screen.
- **Everything runs on BTL** — multi-model routing behind one OpenAI-compatible gateway (see below).

## Features

- Streaming AI narration with a scene-aware, gated storyline and a win state
- **Objectives, inventory, and memory-gated progression** (a real game, not just a chatbot)
- **Glass-box memory:** a live "the GM remembered" retrieval trace + an editable world panel
- **AI pixel art on BTL:** a portrait for every NPC / item / location, full-bleed **scene backgrounds** per location, and a bespoke **victory tableau** at the end
- **Showdown:** naive-vs-BTL cost race, context thermometer, shareable savings card
- Clickable choices, spoken narration (TTS), ambient audio, three genres, per-session isolation

## 🧠 BTL Runtime routes & models used

**Base URL:** `https://api.badtheorylabs.com/v1`

| Endpoint | Use |
|---|---|
| `POST /v1/chat/completions` (streaming) | Real-time GM narration |
| `POST /v1/chat/completions` | Referee (game-state + choices), chronicler (entity extraction) |
| `POST /v1/chat/completions` + `modalities:["image","text"]` | Pixel-art generation |
| `GET /v1/models` | Model discovery / diagnostics |
| `GET /v1/usage/summary` | Runtime-reported savings (best-effort) |

**Models routed through the gateway:**
- **`deepseek-v4-flash`** — GM narration (streamed)
- **`gpt-4o-mini`** — the *referee* (judges game state + generates fresh choices) and *chronicler* (extracts world entities); auto-falls back to `deepseek-v4-flash` on credit limits
- **`gemini-2.5-flash-image`** — all pixel art (portraits, scene backgrounds, victory tableaus)

> The whole loop — story, rules, and art — is one gateway routing three models. That's the demo.

## Architecture

Express app. The browser talks only to the app server; the server holds the BTL key and calls the runtime. Game state (turns, world memory, quest, cost ledger) persists in SQLite. Generated art is cached to disk by name+genre so it's generated once and reused.

```
Browser ──► Hearth server (server.js) ──► BTL Runtime  (narration · referee · image)
                                     └──► SQLite        (memory · quest · Showdown ledger)
```

- `server.js` — game engine, BTL calls, Showdown math, image pipeline
- `public/index.html` — the full UI (single file)
- `card.js` — dynamic savings-card renderer (satori + resvg)

## Run locally

```bash
npm install
BTL_API_KEY=sk-... node server.js   # serves on $PORT (default 3000)
```

Optional env: `BTL_MODEL`, `EXTRACT_MODEL`, `IMG_MODEL`, `IMG_PROVIDER`.

---

*Built on the BTL Runtime · Bad Theory Labs Hackathon 2026*
*$BTHEORY on Solana: `E54u2LpWSNZ5LqLitetfw7Ajc7t4phCPHCJuJVRPpump`*
