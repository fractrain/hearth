/**
 * Hearth — an AI game master with a living world, built on the BTL Runtime.
 *
 * The world's memory (NPCs, locations, items, quests) IS the glass box. Every GM
 * turn shows what it recalled. "Showdown" races the real BTL cost against a naive
 * client that re-sends the entire transcript every turn — so as the campaign
 * grows, naive balloons while Hearth stays flat. Efficiency becomes the plot.
 *
 *   Browser -> this Express server -> BTL Runtime (OpenAI-compatible) + Dashboard DB
 *
 * Provider tiers (auto precedence): live (BTL_API_KEY) > preview (OPENROUTER_API_KEY)
 * > simulation (built-in GM). Swapping tiers is an env-var change, no code edits.
 */
const express = require('express');
const path = require('path');
const fs = require('fs');
const { renderSavingsCard } = require('./card');

const app = express();
app.use(express.json({ limit: '1mb' }));
const PORT = process.env.PORT || 3000;

// ── Dashboard API (persistence) ──
const DASH = process.env.DASHBOARD_BASE || `http://localhost:${process.env.DASHBOARD_PORT || 4000}`;
const DASH_TOKEN = process.env.DASHBOARD_TOKEN;
const GROUP = process.env.ARTIFACT_GROUP || 'bad_theory_labs';
const DASH_AUTH = { Authorization: `Bearer ${DASH_TOKEN}`, 'Content-Type': 'application/json' };

// ── Provider config ──
const BTL_BASE = process.env.BTL_BASE_URL || 'https://api.badtheorylabs.com/v1';
// Key resolution: env var first, else a server-side key file (.btlkey) — kept
// out of the browser (dotfile, never served) and out of source control.
function readKeyFile() { try { return fs.readFileSync(path.join(__dirname, '.btlkey'), 'utf8').trim(); } catch { return ''; } }
const BTL_KEY = process.env.BTL_API_KEY || readKeyFile();
// GM model. BTL scoped our workspace to gpt-4o-mini + DeepSeek models; deepseek-v4-flash
// is a fast, strong DeepSeek route for narration. (btl-2 needs paid credits / not enabled.)
const BTL_MODEL = process.env.BTL_MODEL || 'deepseek-v4-flash';
const PREVIEW_KEY = process.env.PREVIEW_API_KEY || process.env.OPENROUTER_API_KEY || '';
const PREVIEW_BASE = process.env.PREVIEW_BASE_URL || 'https://openrouter.ai/api/v1';
const PREVIEW_MODEL = process.env.PREVIEW_MODEL || 'openai/gpt-4o-mini';

const PROVIDER = BTL_KEY
  ? { mode: 'live', label: `Live · ${BTL_MODEL}`, base: BTL_BASE, key: BTL_KEY, model: BTL_MODEL }
  : PREVIEW_KEY
  ? { mode: 'preview', label: `Preview · ${PREVIEW_MODEL}`, base: PREVIEW_BASE, key: PREVIEW_KEY, model: PREVIEW_MODEL }
  : { mode: 'simulation', label: 'Simulation mode', base: null, key: null, model: 'simulation' };
const REAL = PROVIDER.mode !== 'simulation';
const LIVE = PROVIDER.mode === 'live';
const ANSWER_MODEL = PROVIDER.model;
const EXTRACT_MODEL = process.env.EXTRACT_MODEL || (
  // Referee + chronicler model. gpt-4o-mini gives a nice cross-provider routing
  // story (DeepSeek narrates, OpenAI referees). It's PAID though, so if BTL
  // credits dip it 402s — hence EXTRACT_FALLBACK below (a free model) kicks in.
  LIVE ? (process.env.BTL_LITE_MODEL || 'gpt-4o-mini')
  : PROVIDER.mode === 'preview' ? (process.env.PREVIEW_EXTRACT_MODEL || 'openai/gpt-4o-mini')
  : 'heuristic');
// Free fallback the referee/chronicler auto-switch to if the primary hits 402.
const EXTRACT_FALLBACK = process.env.EXTRACT_FALLBACK || 'deepseek-v4-flash';
// Cheap-model call that survives credit dips: try primary, fall back on 402/error.
async function extractChat(messages, maxTokens) {
  try { return await providerChat(messages, { model: EXTRACT_MODEL, maxTokens }); }
  catch (e) {
    if (EXTRACT_FALLBACK && EXTRACT_FALLBACK !== EXTRACT_MODEL) {
      console.warn(`extract model ${EXTRACT_MODEL} failed (${e.message}); falling back to ${EXTRACT_FALLBACK}`);
      return providerChat(messages, { model: EXTRACT_FALLBACK, maxTokens });
    }
    throw e;
  }
}
const ROUTING = { narrated_by: REAL ? ANSWER_MODEL : 'simulation', chronicled_by: REAL ? EXTRACT_MODEL : 'heuristic', illustrative: !REAL };

const PRICE_IN = Number(process.env.BTL_PRICE_IN || 0.005);
const PRICE_OUT = Number(process.env.BTL_PRICE_OUT || 0.015);

// ── Portrait art — provider-agnostic (OpenRouter now; BTL the moment they ship
// an image model). Flip by setting IMG_PROVIDER=btl + IMG_MODEL=<btl slug>; the
// BTL image key reuses the existing .btlkey (covered by hackathon credits). ──
function readORKey() { try { return fs.readFileSync(path.join(__dirname, '.orkey'), 'utf8').trim(); } catch { return ''; } }
const OR_KEY = process.env.OPENROUTER_API_KEY || readORKey();
// Prefer BTL for images (confirmed working with our key + covered by hackathon
// credits + on-brand). Falls back to OpenRouter if no BTL key.
const IMG_PROVIDER = process.env.IMG_PROVIDER || (BTL_KEY ? 'btl' : (OR_KEY ? 'openrouter' : ''));
const IMG = IMG_PROVIDER === 'btl'
  ? { url: `${BTL_BASE}/chat/completions`, key: BTL_KEY, model: process.env.IMG_MODEL || 'gemini-2.5-flash-image' }
  : { url: 'https://openrouter.ai/api/v1/chat/completions', key: OR_KEY, model: process.env.IMG_MODEL || 'google/gemini-2.5-flash-image' };
const ART_ENABLED = Boolean(IMG.key && IMG_PROVIDER);
const PORTRAIT_DIR = path.join(__dirname, 'public', 'portraits');
const SCENE_DIR = path.join(__dirname, 'public', 'scenes');       // wide establishing shots
const VICTORY_DIR = path.join(__dirname, 'public', 'victory');    // per-campaign climax tableaus
for (const d of [PORTRAIT_DIR, SCENE_DIR, VICTORY_DIR]) { try { fs.mkdirSync(d, { recursive: true }); } catch {} }
const ART_KINDS = new Set(['npc', 'location', 'item']);  // the visual ones; quests/lore keep the emblem
const _artInFlight = new Set();
let _artOutOfCredits = false;   // trips when the image balance is exhausted -> stop hammering
let sharp = null; try { sharp = require('sharp'); } catch {}

// Core image call: prompt -> resized PNG buffer (or throws). Shared by portraits,
// scenes, and the victory tableau.
async function callImage(prompt, w, h) {
  const r = await fetch(IMG.url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${IMG.key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: IMG.model, modalities: ['image', 'text'], max_tokens: 8192, messages: [{ role: 'user', content: prompt }] }),
  });
  if (!r.ok) throw new Error(`image ${r.status}: ${(await r.text()).slice(0, 200)}`);
  const j = await r.json();
  const m = j.choices?.[0]?.message || {};
  const url = m.images?.[0]?.image_url?.url || m.images?.[0]?.url
    || (Array.isArray(m.content) ? m.content.find((c) => c.image_url)?.image_url?.url : null)
    || (j.data?.[0]?.b64_json && `data:image/png;base64,${j.data[0].b64_json}`);
  if (!url || !url.includes(',')) throw new Error('no image in response');
  const rawB = Buffer.from(url.split(',', 2)[1], 'base64');
  return sharp ? await sharp(rawB).resize(w, h, { fit: 'cover' }).png({ quality: 90 }).toBuffer() : rawB;
}

const approxTokens = (s) => Math.max(1, Math.ceil((s || '').length / 4));
const nowISO = () => new Date().toISOString();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const SESSION = 'default';
// Per-browser session isolation: each player's game is scoped to their own id
// (sent as a header/query by the client). Falls back to 'default'.
function sid(req) { return (String(req.get('x-hearth-session') || req.query.s || 'default').replace(/[^a-zA-Z0-9_-]/g, '') || 'default').slice(0, 64); }

async function dbQuery(sql, params = []) {
  const url = `${DASH}/api/db/${GROUP}/database/query?sql=${encodeURIComponent(sql)}&params=${encodeURIComponent(JSON.stringify(params))}`;
  const r = await fetch(url, { headers: DASH_AUTH });
  if (!r.ok) throw new Error(`dbQuery ${r.status}: ${await r.text()}`);
  const j = await r.json();
  return j.rows || j.result || j || [];
}
async function dbExec(sql, params = []) {
  const r = await fetch(`${DASH}/api/db/${GROUP}/database/execute`, { method: 'POST', headers: DASH_AUTH, body: JSON.stringify({ sql, params }) });
  if (!r.ok) throw new Error(`dbExec ${r.status}: ${await r.text()}`);
  return r.json();
}

// ──────────────────────────────────────────────────────────────────────────────
// GENRE PACKS — seed worlds + a simulation GM so the whole game is playable with
// no key. Real providers replace the sim GM but reuse the same seeds + state.
// ──────────────────────────────────────────────────────────────────────────────
const GENRES = {
  fantasy: {
    title: 'The Ember Tavern',
    intro: "Rain hammers the shutters of the Ember Tavern. The hearth spits sparks as MARA the innkeeper slides a chipped mug toward you. \"You're the one asking about the missing girl,\" she murmurs. \"Careful who hears that.\" A hooded figure in the corner has not touched their wine.",
    seeds: [
      { name: 'Mara the Innkeeper', kind: 'npc', detail: 'Wary but kind; knows the village\'s secrets.', importance: 0.8 },
      { name: 'The Ember Tavern', kind: 'location', detail: 'A storm-battered inn with a roaring hearth.', importance: 0.7 },
      { name: 'The Missing Girl', kind: 'quest', detail: 'A village child vanished three nights ago.', importance: 0.9, pinned: 1 },
      { name: 'Hooded Figure', kind: 'npc', detail: 'Silent, watchful, untouched wine.', importance: 0.6 },
    ],
    npcs: ['a one-eyed trapper', 'a frightened stableboy', 'the blind seer Wren', 'a sellsword named Cole'],
    places: ['the rotting Mill Road', 'the old chapel ruins', 'the flooded cellar', 'the whispering woods'],
    items: ['a rusted iron key', 'a child\'s muddy ribbon', 'a silver-edged dagger', 'a torn page of scripture'],
  },
  space: {
    title: 'Derelict: The Sundance',
    intro: "Emergency lights bleed red across the corridor. The salvage hauler SUNDANCE drifts dead in orbit, and your boots clang on frost-rimed deck plating. A synthetic voice crackles from a wall panel: \"Oh good. A pulse. I'm AVA, what's left of this ship's mind. We have a... situation in the cargo hold.\"",
    seeds: [
      { name: 'AVA', kind: 'npc', detail: 'The ship\'s damaged AI; dry humor, hidden agenda.', importance: 0.85 },
      { name: 'The Sundance', kind: 'location', detail: 'A dead salvage hauler adrift in orbit.', importance: 0.7 },
      { name: 'Situation in the Hold', kind: 'quest', detail: 'AVA is hiding what happened to the crew.', importance: 0.9, pinned: 1 },
    ],
    npcs: ['a panicked stowaway', 'the frozen corpse of the captain', 'a malfunctioning repair drone', 'a voice on a dead crewman\'s radio'],
    places: ['the breached cargo hold', 'the flickering med-bay', 'the reactor catwalk', 'the captain\'s sealed quarters'],
    items: ['a keycard stained with oil', 'a half-charged plasma cutter', 'an encrypted data slate', 'an oxygen canister at 12%'],
  },
  noir: {
    title: 'The Glasswater Case',
    intro: "Neon bleeds through the venetian blinds of your office. It's 2 a.m. when SERAPHINE LOMBARD walks in — too expensive for this part of town. \"My brother's dead,\" she says, dropping a photograph on your desk. \"The police call it suicide. I call it Tuesday for the Glasswater family.\" The rain hasn't stopped in nine days.",
    seeds: [
      { name: 'Seraphine Lombard', kind: 'npc', detail: 'Wealthy client; grieving, or playing you.', importance: 0.85 },
      { name: 'Your Office', kind: 'location', detail: 'A rain-streaked PI office downtown.', importance: 0.6 },
      { name: 'The Glasswater Death', kind: 'quest', detail: 'A "suicide" the client insists is murder.', importance: 0.9, pinned: 1 },
    ],
    npcs: ['a nervous coroner', 'a crooked beat cop named Dolan', 'a jazz singer who saw too much', 'the dead man\'s lawyer'],
    places: ['the Glasswater estate', 'the rain-slick docks', 'a smoke-filled jazz club', 'the city morgue'],
    items: ['a blackmail photograph', 'a monogrammed lighter', 'a bullet that doesn\'t match', 'a torn nightclub matchbook'],
  },
};

// ──────────────────────────────────────────────────────────────────────────────
// WORLD STATE — chronicle (extract) + recall (retrieve)
// ──────────────────────────────────────────────────────────────────────────────
const KINDS = ['npc', 'location', 'item', 'quest', 'lore', 'event'];

// ── QUESTS — the game layer. Each world has a goal + an ordered objective chain.
// Gated objectives can only be completed once the player POSSESSES the required
// item — the GM enforces this using remembered inventory (memory IS the mechanic).
const QUESTS = {
  fantasy: {
    goal: 'Find the missing girl and bring the truth to light.',
    objectives: [
      { key: 'lead', title: 'Uncover who might have taken the girl' },
      { key: 'enter', title: 'Get inside the locked old mill', gate: 'a key or means to open the mill' },
      { key: 'proof', title: "Find proof of the culprit's guilt" },
      { key: 'free', title: 'Confront the culprit and free the girl', gate: 'the proof of guilt', final: true },
    ],
  },
  space: {
    goal: "Uncover the crew's fate and get off the Sundance alive.",
    objectives: [
      { key: 'fate', title: 'Discover what happened to the crew' },
      { key: 'access', title: 'Reach the sealed section of the ship', gate: 'a keycard or cutting tool' },
      { key: 'truth', title: 'Find the truth AVA is hiding' },
      { key: 'escape', title: 'Escape the Sundance — or shut AVA down', gate: 'a way off the ship', final: true },
    ],
  },
  noir: {
    goal: 'Solve the Glasswater death and name the killer.',
    objectives: [
      { key: 'murder', title: 'Prove it was murder, not suicide' },
      { key: 'evidence', title: 'Recover a hard piece of evidence', gate: 'access to a locked place or person' },
      { key: 'witness', title: 'Break the key witness' },
      { key: 'accuse', title: 'Name the killer with proof', gate: 'enough evidence to accuse', final: true },
    ],
  },
};
async function getQuest(sess = SESSION) {
  const rows = await dbQuery('SELECT goal, status, objectives, inventory, scene, victory_image FROM hearth_quest WHERE session=? LIMIT 1', [sess]);
  if (!rows[0]) return null;
  const r = rows[0];
  try { return { goal: r.goal, status: r.status || 'playing', objectives: JSON.parse(r.objectives || '[]'), inventory: JSON.parse(r.inventory || '[]'), scene: r.scene || '', victory_image: r.victory_image || '' }; }
  catch { return { goal: r.goal, status: 'playing', objectives: [], inventory: [], scene: r.scene || '', victory_image: r.victory_image || '' }; }
}
async function saveQuest(sess, q) {
  await dbExec('UPDATE hearth_quest SET goal=?, status=?, objectives=?, inventory=?, scene=?, victory_image=?, updated_at=? WHERE session=?',
    [q.goal, q.status, JSON.stringify(q.objectives), JSON.stringify(q.inventory), q.scene || '', q.victory_image || '', nowISO(), sess]);
}

function heuristicChronicle(text) {
  const out = [];
  // Capitalized multi-word proper nouns -> npc/location candidates
  const proper = text.match(/\b([A-Z][a-z]+(?:\s+(?:of|the|[A-Z][a-z]+)){0,3})\b/g) || [];
  for (const p of proper) {
    if (p.length < 4 || /^(The|A|An|You|It|But|And|Rain|Neon)$/.test(p)) continue;
    const kind = /tavern|office|hold|bay|road|chapel|woods|estate|docks|club|morgue|cellar|mill|ship|quarters/i.test(p) ? 'location' : 'npc';
    out.push({ name: p.slice(0, 60), kind, detail: '', importance: 0.55 });
  }
  // Items via "a/an X"
  const items = text.match(/\b(?:a|an)\s+([a-z][a-z\- ]{3,30}?(?:key|dagger|ribbon|slate|cutter|card|lighter|photograph|canister|page|matchbook|radio|drone))\b/gi) || [];
  for (const it of items) out.push({ name: it.replace(/^(a|an)\s+/i, '').trim().slice(0, 60), kind: 'item', importance: 0.5 });
  // de-dupe + drop fragment/pronoun names
  const seen = new Set();
  return out.filter((m) => { if (!validEntityName(m.name)) return false; const k = m.name.toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true; }).slice(0, 6);
}

// Reject fragment/pronoun "names" the LLM sometimes emits ("Your", "Behind the", "Will").
const BAD_NAMES = new Set(['your', 'you', 'yours', 'me', 'my', 'mine', 'will', 'would', 'shall', 'behind', 'the', 'then', 'there', 'here', 'this', 'that', 'these', 'those', 'they', 'them', 'it', 'its', 'when', 'where', 'what', 'which', 'while', 'who', 'something', 'someone', 'somewhere', 'nothing', 'now', 'soon', 'later', 'yes', 'no', 'maybe', 'and', 'but', 'with', 'into', 'onto', 'from', 'toward', 'towards', 'before', 'after', 'him', 'her', 'his', 'she', 'he', 'we', 'us', 'our']);
const TRAIL_STOP = new Set(['of', 'the', 'a', 'an', 'to', 'in', 'on', 'with', 'behind', 'into', 'from', 'toward', 'towards', 'and', 'but', 'for', 'at', 'by']);
function validEntityName(name) {
  const n = String(name || '').trim();
  if (n.length < 3) return false;
  const words = n.toLowerCase().split(/\s+/);
  if (BAD_NAMES.has(words[0]) && words.length === 1) return false;
  if (words.every((w) => BAD_NAMES.has(w) || TRAIL_STOP.has(w))) return false;   // all filler
  if (TRAIL_STOP.has(words[words.length - 1])) return false;                     // dangling "Behind the"
  if (!/[a-z]/i.test(n)) return false;
  return true;
}

async function chronicle(playerText, gmText, knownNames = []) {
  if (!REAL) return heuristicChronicle(`${playerText}\n${gmText}`);
  const known = knownNames.length ? `\n\nExisting entities (do NOT re-add these; only use these EXACT names if referring to them, and only output entities that are genuinely NEW or changed):\n${knownNames.map((n) => `- ${n}`).join('\n')}` : '';
  const sys = `You are the chronicler of an interactive fiction game. From the player action and GM narration, extract NEW or CHANGED world entities. Return ONLY JSON: {"entities":[{"name":"...","kind":"npc|location|item|quest|lore|event","detail":"one short clause","importance":0-1}]}. Use full canonical names (e.g. "Mara the Innkeeper", not "Mara"). Only include things worth remembering. If nothing new, return {"entities":[]}.${known}`;
  const input = `PLAYER: ${playerText}\nGM: ${gmText}`;
  try {
    const out = await extractChat([{ role: 'system', content: sys }, { role: 'user', content: input }], 700);
    const txt = out.text || '{}';
    const json = JSON.parse(txt.slice(txt.indexOf('{'), txt.lastIndexOf('}') + 1));
    return (json.entities || []).map((e) => ({
      name: String(e.name || '').slice(0, 60),
      kind: KINDS.includes(e.kind) ? e.kind : 'lore',
      detail: String(e.detail || '').slice(0, 160),
      importance: typeof e.importance === 'number' ? e.importance : 0.6,
    })).filter((e) => validEntityName(e.name)).slice(0, 8);
  } catch (e) {
    console.error('chronicle failed, heuristic:', e.message);
    return heuristicChronicle(`${playerText}\n${gmText}`);
  }
}

function tokenize(s) { return (s.toLowerCase().match(/[a-z0-9']+/g) || []).filter((w) => w.length > 2); }
const STOP = new Set('the and for that this with you your are was has have not but they them then there here will would can could should about into over from what when where which the a an of to in on'.split(' '));

async function recall(query, k = 6, sess = SESSION) {
  const world = await dbQuery("SELECT id, name, kind, detail, pinned, importance FROM hearth_world WHERE session=? AND status='active' ORDER BY pinned DESC, importance DESC, updated_at DESC LIMIT 200", [sess]);
  const qTokens = tokenize(query).filter((w) => !STOP.has(w));
  const scored = world.map((m) => {
    const mt = new Set([...tokenize(m.name), ...tokenize(m.detail || '')]);
    let hits = 0; for (const q of qTokens) if (mt.has(q)) hits++;
    let score = hits + (m.pinned ? 3 : 0) + (m.importance || 0.6);
    return { ...m, score };
  }).sort((a, b) => b.score - a.score);

  // Always keep pinned + top-importance present; backfill so the GM has a world.
  let top = scored.filter((m) => m.score > (m.pinned ? 0 : 0.9)).slice(0, k);
  if (top.length < Math.min(k, world.length)) {
    const have = new Set(top.map((m) => m.id));
    for (const m of scored) { if (top.length >= k) break; if (!have.has(m.id)) top.push({ ...m, backfill: true }); }
  }
  return { used: top, pool: world.length };
}

// ──────────────────────────────────────────────────────────────────────────────
// PROVIDER CALLS
// ──────────────────────────────────────────────────────────────────────────────
async function providerChat(messages, opts = {}) {
  const { maxTokens = 600, model = PROVIDER.model } = opts;
  const r = await fetch(`${PROVIDER.base}/chat/completions`, { method: 'POST', headers: { Authorization: `Bearer ${PROVIDER.key}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ model, messages, max_tokens: maxTokens }) });
  if (!r.ok) throw new Error(`${PROVIDER.mode} chat ${r.status}: ${await r.text()}`);
  const j = await r.json();
  return { text: j.choices?.[0]?.message?.content || '', usage: j.usage || null };
}
async function* providerChatStream(messages, opts = {}) {
  const { maxTokens = 600, model = PROVIDER.model } = opts;
  const r = await fetch(`${PROVIDER.base}/chat/completions`, { method: 'POST', headers: { Authorization: `Bearer ${PROVIDER.key}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ model, messages, max_tokens: maxTokens, stream: true }) });
  if (!r.ok || !r.body) throw new Error(`${PROVIDER.mode} stream ${r.status}`);
  const dec = new TextDecoder(); let buf = '';
  for await (const chunk of r.body) {
    buf += dec.decode(chunk, { stream: true });
    const lines = buf.split('\n'); buf = lines.pop() || '';
    for (const line of lines) {
      const s = line.trim(); if (!s.startsWith('data:')) continue;
      const p = s.slice(5).trim(); if (p === '[DONE]') return;
      try { const j = JSON.parse(p); const d = j.choices?.[0]?.delta?.content; if (d) yield d; } catch {}
    }
  }
}

// ── Simulation GM ──
function hashStr(s) { let h = 0; for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0; return Math.abs(h); }
const pick = (arr, seed) => arr[seed % arr.length];

function simGM(action, recalled, genreKey, turnNo) {
  const g = GENRES[genreKey] || GENRES.fantasy;
  const seed = hashStr(action + turnNo);
  const a = action.toLowerCase();
  const names = recalled.filter((m) => m.kind === 'npc').map((m) => m.name);
  const places = recalled.filter((m) => m.kind === 'location').map((m) => m.name);
  // Track which referenced entities are NEW (drawn from the genre pool) so the
  // sim GM can declare them cleanly — no prose-scraping needed.
  const ent = [];
  const whoNew = !names.length;
  const placeNew = !places.length;
  const who = names.length ? pick(names, seed) : pick(g.npcs, seed);
  const place = places.length ? pick(places, seed >> 1) : pick(g.places, seed);
  if (whoNew) ent.push({ name: titleCase(who), kind: 'npc', importance: 0.55 });
  if (placeNew) ent.push({ name: titleCase(place), kind: 'location', importance: 0.55 });
  // One typed "new thing" with a known kind (so the world graph stays clean).
  const pool = pick([{ list: g.items, kind: 'item' }, { list: g.npcs, kind: 'npc' }, { list: g.places, kind: 'location' }], seed >> 2);
  const newThing = pick(pool.list, seed >> 4);
  ent.push({ name: titleCase(newThing), kind: pool.kind, importance: 0.5 });

  let body;
  if (/\b(look|examine|inspect|search|investigate)\b/.test(a)) {
    body = pick([
      `You study your surroundings. Near ${place}, something catches your eye — ${newThing}, half-hidden and waiting. ${who} watches you notice it.`,
      `Searching carefully, you uncover ${newThing}. The air tightens. "You weren't meant to find that," ${who} says quietly.`,
    ], seed);
  } else if (/\b(talk|ask|speak|tell|say|question)\b/.test(a)) {
    body = pick([
      `${who} leans closer. "What you're chasing leads back to ${place}," they whisper. "And to ${newThing}. Trust no one who smiles too quickly."`,
      `${who}'s expression hardens at your words. "Ask the wrong person that and you'll end up like the others. But... ${place} holds an answer."`,
    ], seed);
  } else if (/\b(go|walk|enter|travel|move|head|leave)\b/.test(a)) {
    body = pick([
      `You make your way toward ${place}. The path is wrong somehow — too quiet. Ahead, ${who} blocks your way, holding ${newThing}.`,
      `${place} rises before you, colder than you remember. A sound behind you: ${who}, following. They have not yet decided if you are friend or threat.`,
    ], seed);
  } else if (/\b(take|grab|pick|steal|open)\b/.test(a)) {
    body = pick([
      `You take ${newThing}. It's heavier with meaning than weight. From ${place}, ${who} calls out — they saw.`,
      `Your fingers close around ${newThing}. A door you didn't notice swings open near ${place}, and ${who} steps through.`,
    ], seed);
  } else if (/\b(attack|fight|hit|draw|strike|kill)\b/.test(a)) {
    body = pick([
      `Steel and nerve. ${who} reacts faster than you expected, and the fight spills across ${place}. You gain the upper hand — barely — and ${newThing} clatters loose between you.`,
      `Violence erupts. ${who} is no easy mark. When it's over, you stand breathing hard near ${place}, ${newThing} now in your possession and new questions in your head.`,
    ], seed);
  } else {
    body = pick([
      `Your choice ripples outward. ${who} takes note, and the matter of ${place} grows more tangled. Something about ${newThing} won't leave your mind.`,
      `The world answers your action. Near ${place}, ${who} shifts their stance. The path forward now seems to run through ${newThing}.`,
    ], seed);
  }
  const hooks = ['What do you do?', 'How do you respond?', 'Where to now?', 'Your move.'];
  const seen = new Set();
  const entities = ent.filter((e) => { const k = e.name.toLowerCase(); if (!e.name || seen.has(k)) return false; seen.add(k); return true; });
  const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);
  const opts = [`Ask ${who} what they're hiding`, `Head to ${place}`, `Examine ${titleCase(newThing)}`].map(cap);
  const gained = pool.kind === 'item' ? titleCase(newThing) : 'none';
  return { text: `${body}\n\n${pick(hooks, seed >> 3)}\nPROGRESS: obtained=${gained}; completed=none; status=playing\nCHOICES: ${opts.join(' || ')}`, entities };
}
function titleCase(s) { return String(s || '').replace(/(^|\s)([a-z])/g, (m, sp, c) => sp + c.toUpperCase()).replace(/^(A|An|The)\s+/i, ''); }

// ──────────────────────────────────────────────────────────────────────────────
// SHOWDOWN — naive (resend whole transcript, uncached) vs BTL (cached prefix +
// compressed recent window + retrieved world state). Naive grows every turn.
// ──────────────────────────────────────────────────────────────────────────────
function computeShowdown({ allTurns, recalledTokens, actionText, gmText }) {
  const PREFIX = 320;                                  // GM system + rules
  const transcriptTokens = allTurns.reduce((s, t) => s + approxTokens(t.content), 0);
  const recentWindow = allTurns.slice(-6).reduce((s, t) => s + approxTokens(t.content), 0);
  const actionTokens = approxTokens(actionText);
  const outTokens = approxTokens(gmText);

  // Naive: full prefix + ENTIRE transcript, re-sent uncached, every single turn.
  const naiveContext = PREFIX + transcriptTokens + actionTokens;
  // BTL: prefix cached (~10%), only a compressed recent window, plus the small
  // retrieved world state (bounded — this is the whole point).
  const btlContext = Math.round(PREFIX * 0.10) + Math.round(recentWindow * 0.5) + recalledTokens + actionTokens;

  const costNaive = (naiveContext / 1000) * PRICE_IN + (outTokens / 1000) * PRICE_OUT;
  const costBtl = (btlContext / 1000) * PRICE_IN + (outTokens / 1000) * PRICE_OUT;
  return {
    naive_tokens: naiveContext + outTokens,
    btl_tokens: btlContext + outTokens,
    tokens_saved: Math.max(0, naiveContext - btlContext),
    cost_naive: costNaive,
    cost_btl: costBtl,
    naive_context: naiveContext,
    btl_context: btlContext,
    breakdown: { cached_prefix_saved: Math.round(PREFIX * 0.9), history_saved: Math.max(0, transcriptTokens - Math.round(recentWindow * 0.5)), world_state: recalledTokens, out_tokens: outTokens },
  };
}

// ──────────────────────────────────────────────────────────────────────────────
// GAME ENGINE
// ──────────────────────────────────────────────────────────────────────────────
async function currentGenre(sess = SESSION) {
  const rows = await dbQuery("SELECT detail FROM hearth_world WHERE session=? AND kind='meta' AND name='genre' LIMIT 1", [sess]);
  return rows[0]?.detail || 'fantasy';
}

const STARTER_CHOICES = {
  fantasy: ['Ask Mara about the missing girl', 'Study the hooded figure in the corner', 'Order a drink and listen'],
  space: ['Ask AVA what happened to the crew', 'Investigate the cargo hold', "Check the ship's systems"],
  noir: ['Press Seraphine for details', 'Examine the photograph on the desk', 'Pour a drink and think it over'],
};
async function startGame(genreKey, sess = SESSION) {
  const g = GENRES[genreKey] || GENRES.fantasy;
  await dbExec('DELETE FROM hearth_ledger WHERE session=?', [sess]);
  await dbExec('DELETE FROM hearth_turns WHERE session=?', [sess]);
  await dbExec('DELETE FROM hearth_world WHERE session=?', [sess]);
  await dbExec("INSERT INTO hearth_world (session, name, kind, detail, status, importance) VALUES (?,?,?,?,?,?)", [sess, 'genre', 'meta', genreKey, 'hidden', 0]);
  for (const s of g.seeds) {
    await dbExec('INSERT INTO hearth_world (session, name, kind, detail, pinned, importance, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)',
      [sess, s.name, s.kind, s.detail || '', s.pinned || 0, s.importance || 0.6, nowISO(), nowISO()]);
  }
  await dbExec('INSERT INTO hearth_turns (session, role, content, choices, created_at) VALUES (?,?,?,?,?)', [sess, 'gm', g.intro, JSON.stringify(STARTER_CHOICES[genreKey] || []), nowISO()]);
  // initialize the quest (objectives all incomplete, empty inventory)
  const q = QUESTS[genreKey] || QUESTS.fantasy;
  await dbExec('DELETE FROM hearth_quest WHERE session=?', [sess]);
  await dbExec('INSERT INTO hearth_quest (session, goal, status, objectives, inventory, updated_at) VALUES (?,?,?,?,?,?)',
    [sess, q.goal, 'playing', JSON.stringify(q.objectives.map((o) => ({ ...o, done: false }))), '[]', nowISO()]);
  return { title: g.title, intro: g.intro };
}

const NAME_STOP = new Set(['the', 'a', 'an', 'of', 'to']);
function nameWords(s) { return String(s || '').toLowerCase().trim().split(/\s+/).filter(Boolean); }
// True if one name is a subset of the other (e.g. "Mara" ⊂ "Mara the Innkeeper"),
// sharing at least one non-stopword — catches the LLM chronicler's near-dupes.
function sameEntity(a, b) {
  const aw = new Set(nameWords(a)), bw = new Set(nameWords(b));
  if (![...aw].some((w) => !NAME_STOP.has(w))) return false;
  const [small, big] = aw.size <= bw.size ? [aw, bw] : [bw, aw];
  if (![...small].every((w) => big.has(w))) return false;
  return [...small].some((w) => !NAME_STOP.has(w));
}
async function upsertEntity(e, turnId, sess = SESSION) {
  const existing = await dbQuery("SELECT id, name FROM hearth_world WHERE session=? AND status='active' AND kind!='meta' LIMIT 300", [sess]);
  const match = existing.find((x) => sameEntity(x.name, e.name));
  if (match) {
    if (e.detail) await dbExec('UPDATE hearth_world SET detail=?, updated_at=? WHERE id=?', [e.detail, nowISO(), match.id]);
    return false;
  }
  await dbExec('INSERT INTO hearth_world (session, name, kind, detail, importance, source_turn_id, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)',
    [sess, e.name, e.kind, e.detail || '', e.importance || 0.6, turnId, nowISO(), nowISO()]);
  return true;
}

// Shared prep for a turn.
async function prepareTurn(action, sess = SESSION) {
  const ins = await dbExec('INSERT INTO hearth_turns (session, role, content, created_at) VALUES (?,?,?,?)', [sess, 'player', action, nowISO()]);
  const playerTurnId = ins.lastInsertRowid;
  const genreKey = await currentGenre(sess);
  const recalled = await recall(action, 6, sess);
  const allTurns = await dbQuery('SELECT role, content FROM hearth_turns WHERE session=? ORDER BY id ASC LIMIT 400', [sess]);
  const turnNo = allTurns.length;

  const worldBlock = recalled.used.map((m) => `- [${m.kind}] ${m.name}${m.detail ? ': ' + m.detail : ''}`).join('\n') || '(the world is new)';

  // Game state — objectives + inventory. Gated objectives require the item first.
  const quest = await getQuest(sess);
  let questBlock = '';
  if (quest) {
    const objLines = quest.objectives.map((o) => `- [${o.done ? 'x' : ' '}] (${o.key}) ${o.title}${o.gate ? ` — GATED: requires ${o.gate}` : ''}${o.final ? ' [FINAL]' : ''}`).join('\n');
    const inv = quest.inventory.length ? quest.inventory.map((i) => i.name).join(', ') : '(empty)';
    questBlock = `\n\nThis is a GAME with a goal and objectives — treat it like one.\nGOAL: ${quest.goal}\nOBJECTIVES (complete roughly in order; [x]=done):\n${objLines}\nINVENTORY: ${inv}\n\nRULES:\n- A GATED objective can ONLY be completed once the player POSSESSES the required item (check INVENTORY). If they attempt a gated action without it, narrate the obstacle blocking them and do NOT complete it.\n- Reward exploration: when the player would plausibly find/receive a key item, grant it.\n- Complete the FINAL objective only at a satisfying climax; that wins the game.`;
  }

  const systemPrompt = `You are the Game Master of an immersive interactive fiction. Narrate vividly in second person, 2–4 sentences, present tense. Advance the story and MOVE IT FORWARD toward the goal — when the player makes a genuine attempt at an objective, let them succeed and progress (grant items they'd plausibly find/take, resolve objectives at earned moments). Don't stall. Stay strictly consistent with the WORLD STATE below; reuse its names. Never break character, never mention being an AI. Write ONLY the story prose — no lists, no options, no meta.${questBlock}\n\nWORLD STATE:\n${worldBlock}`;
  const recent = allTurns.slice(-8).map((t) => ({ role: t.role === 'gm' ? 'assistant' : 'user', content: t.content }));
  const messages = [{ role: 'system', content: systemPrompt }, ...recent];

  const trace = {
    recalled: recalled.used.map((m) => ({ id: m.id, name: m.name, kind: m.kind, detail: m.detail, pinned: !!m.pinned, reason: m.backfill ? 'salience' : 'match' })),
    pool: recalled.pool,
    cached_prefix: true,
    routing: ROUTING,
    mode: PROVIDER.mode,
  };
  const recalledTokens = recalled.used.reduce((s, m) => s + approxTokens(m.name + (m.detail || '')), 0);
  return { playerTurnId, genreKey, recalled, allTurns, turnNo, messages, trace, recalledTokens, sess };
}

// Split the "CHOICES: a || b || c" line off the narration -> {clean, choices[]}.
function extractChoices(text) {
  const m = String(text || '').match(/\n?\s*CHOICES:\s*(.+)$/is);
  if (!m) return { clean: String(text || '').trim(), choices: [] };
  const clean = text.slice(0, m.index).trim();
  const raw = m[1].split(/\r?\n/)[0];
  const parts = raw.split(/\s*\|\|\s*|\s*\|\s*|\s+\/\/\s+/).map((s) => s.replace(/^["'\-\d.)\s]+/, '').replace(/["']+$/, '').trim()).filter((s) => s.length > 1 && s.length <= 90);
  return { clean, choices: parts.slice(0, 3) };
}

// Strip the "PROGRESS: obtained=..; completed=..; status=.." line -> {clean, progress}.
function extractProgress(text) {
  const m = String(text || '').match(/\n?\s*PROGRESS:\s*(.+)$/im);
  const progress = { obtained: [], completed: [], status: 'playing' };
  if (!m) return { clean: String(text || ''), progress };
  const clean = (text.slice(0, m.index) + text.slice(m.index + m[0].length)).trim();
  const line = m[1].split(/\r?\n/)[0];
  const field = (name) => ((line.match(new RegExp(name + '\\s*=\\s*([^;]*)', 'i')) || [])[1] || '').trim();
  const listify = (s) => s.split(',').map((x) => x.trim()).filter((x) => x && !/^none$/i.test(x)).slice(0, 5);
  progress.obtained = listify(field('obtained'));
  progress.completed = listify(field('completed'));
  const st = field('status').toLowerCase();
  progress.status = /won|win/.test(st) ? 'won' : /lost|lose|dead|fail/.test(st) ? 'lost' : 'playing';
  return { clean, progress };
}

// Referee: a cheap model judges game-state changes each turn (separate from the
// narrator). This is more reliable than asking the storyteller to also do
// bookkeeping — and showcases BTL routing (frontier narrates, cheap referees).
async function refereeProgress(narration, action, quest) {
  if (!REAL || !quest) return { obtained: [], completed: [], status: 'playing', choices: [] };
  const objList = quest.objectives.map((o) => `- ${o.key}: ${o.title}${o.gate ? ` (GATED — needs ${o.gate})` : ''}${o.done ? ' [ALREADY DONE]' : ''}`).join('\n');
  const inv = quest.inventory.map((i) => i.name).join(', ') || '(empty)';
  const sys = 'You are the strict but fair REFEREE of a text-adventure game. Given the player\'s action, the GM\'s LATEST narration, the objectives, and the inventory, do THREE things.\n1) Decide what changed THIS turn: mark an objective "completed" ONLY if the narration shows it genuinely achieved this turn; a GATED objective may only complete if its required item is in INVENTORY; list items gained this turn in "obtained"; set status "won" ONLY if the FINAL objective completed this turn, "lost" only on death/total failure, else "playing".\n2) Propose EXACTLY 3 fresh next actions the player could take RIGHT NOW. They MUST fit the CURRENT scene. Do NOT suggest talking to a character who is dead/gone, nor travelling to a place the player is already in. Prefer actions pushing toward an incomplete objective, and vary them each turn. Each is an imperative in second person, ≤ 9 words.\n3) Name the CURRENT physical location the player is in right now ("scene") — a short place name (2–5 words, e.g. "The flooded mill cellar"). Keep it stable while the player stays there; change it only when they move.\nReturn ONLY JSON: {"obtained":["..."],"completed":["objectiveKey"],"status":"playing|won|lost","choices":["...","...","..."],"scene":"..."}.';
  const usr = `OBJECTIVES:\n${objList}\nINVENTORY: ${inv}\nPLAYER ACTION: ${action}\nGM NARRATION (this is the current scene):\n${narration}`;
  try {
    const out = await extractChat([{ role: 'system', content: sys }, { role: 'user', content: usr }], 500);
    const txt = out.text || '{}';
    const j = JSON.parse(txt.slice(txt.indexOf('{'), txt.lastIndexOf('}') + 1));
    const st = String(j.status || 'playing').toLowerCase();
    return {
      obtained: (j.obtained || []).map((s) => String(s).trim()).filter((s) => s && !/^none$/i.test(s)).slice(0, 4),
      completed: (j.completed || []).map((s) => String(s).trim().toLowerCase()).filter(Boolean).slice(0, 4),
      status: /won|win/.test(st) ? 'won' : /lost|lose/.test(st) ? 'lost' : 'playing',
      choices: (j.choices || []).map((s) => String(s).trim().replace(/^["'\-\d.)\s]+/, '').replace(/["']+$/, '')).filter((s) => s.length > 1 && s.length <= 90).slice(0, 3),
      scene: String(j.scene || '').trim().slice(0, 60),
    };
  } catch (e) { console.error('referee failed:', e.message); return { obtained: [], completed: [], status: 'playing', choices: [], scene: '' }; }
}

// Ask a cheap model for exactly 3 next-action suggestions (used when the GM
// omitted its CHOICES line, so buttons ALWAYS appear).
async function suggestChoices(narration, recalled) {
  if (!REAL) return [];
  try {
    const sys = 'Given the latest interactive-fiction narration, propose EXACTLY 3 short next actions the player could take. Each: an imperative in second person, ≤ 9 words. Return ONLY JSON: {"choices":["...","...","..."]}';
    const hint = (recalled || []).slice(0, 6).map((m) => `${m.kind}: ${m.name}`).join('; ');
    const out = await providerChat([{ role: 'system', content: sys }, { role: 'user', content: `Narration: ${narration}\nKnown entities: ${hint}` }], { model: EXTRACT_MODEL, maxTokens: 200 });
    const txt = out.text || '{}';
    const j = JSON.parse(txt.slice(txt.indexOf('{'), txt.lastIndexOf('}') + 1));
    return (j.choices || []).map((s) => String(s).trim().replace(/^["'\-\d.)\s]+/, '')).filter((s) => s.length > 1 && s.length <= 90).slice(0, 3);
  } catch (e) { return []; }
}
// Rare last-resort backstop — guarantees 3 choices, VARIED per turn (seeded by
// the narration) so it never repeats the same trio like the old version did.
function padChoices(choices, recalled, narration = '') {
  const out = choices.filter(Boolean);
  const seed = (narration || '').length + out.length;
  const of = (kind) => (recalled || []).filter((m) => m.kind === kind);
  const rot = (arr, i) => (arr.length ? arr[(seed + i) % arr.length] : null);
  const npc = rot(of('npc'), 0), loc = rot(of('location'), 1), item = rot(of('item'), 2);
  const cands = [];
  if (item) cands.push(`Examine the ${item.name}`);
  if (npc) cands.push(`Press ${npc.name} for answers`);
  if (loc) cands.push(`Search ${loc.name}`);
  const generics = ['Look for another way forward', 'Search for a hidden clue', 'Push on toward your goal', 'Reconsider what you know', 'Take a careful look around', 'Try a different approach'];
  cands.push(generics[seed % generics.length], generics[(seed + 3) % generics.length]);
  for (const c of cands) { if (out.length >= 3) break; if (!out.some((x) => x.toLowerCase() === c.toLowerCase())) out.push(c); }
  return out.slice(0, 3);
}

async function finalizeTurn({ allTurns, recalledTokens, action, gmText, trace, playerText, simEntities, recalled, sess = SESSION }) {
  // Strip control lines off the narration (sim emits its own; live narrator doesn't).
  const prog = extractProgress(gmText); gmText = prog.clean;
  const ec = extractChoices(gmText); gmText = ec.clean;

  let quest = null; try { quest = await getQuest(sess); } catch (e) { console.error('getQuest failed:', e.message); }

  // Live: ONE referee call returns both game-state changes AND fresh, scene-aware
  // choices (never stale/dead/current). Sim: use the sim GM's own PROGRESS/CHOICES.
  let progress, choices;
  if (simEntities || !quest) { progress = prog.progress; choices = ec.choices; }
  else { const ref = await refereeProgress(gmText, action, quest); progress = ref; choices = ref.choices || []; }
  if (choices.length < 3) choices = padChoices(choices, recalled, gmText);   // rare, varied fallback

  // Apply game progress to the quest (inventory, objective completion, win/lose).
  let questUpdate = null;
  try {
    if (quest && quest.status === 'playing') {
      let changed = false;
      for (const it of (progress.obtained || [])) {
        if (it.length > 1 && !quest.inventory.some((x) => sameEntity(x.name, it))) { quest.inventory.push({ name: it.slice(0, 60) }); changed = true; }
      }
      for (const ck of (progress.completed || [])) {
        const o = quest.objectives.find((o) => o.key.toLowerCase() === ck.toLowerCase() || sameEntity(o.title, ck));
        if (o && !o.done) { o.done = true; changed = true; }
      }
      if (progress.status === 'won') quest.status = 'won';
      else if (progress.status === 'lost') quest.status = 'lost';
      if (quest.status === 'playing' && quest.objectives.length && quest.objectives.every((o) => o.done)) quest.status = 'won';
      if (progress.scene && progress.scene !== quest.scene) { quest.scene = progress.scene; changed = true; }   // track current location for the scene banner
      if (changed || quest.status !== 'playing') { await saveQuest(sess, quest); questUpdate = quest; }
    }
  } catch (e) { console.error('quest update failed:', e.message); }
  // The game just ended — no next actions belong under the final beat.
  if (quest && quest.status && quest.status !== 'playing') choices = [];
  const gIns = await dbExec('INSERT INTO hearth_turns (session, role, content, retrieval, choices, created_at) VALUES (?,?,?,?,?,?)', [sess, 'gm', gmText, JSON.stringify(trace), JSON.stringify(choices), nowISO()]);
  const gmTurnId = gIns.lastInsertRowid;
  // chronicle world changes — sim declares its own entities; real mode uses the LLM chronicler.
  let entities;
  if (simEntities) entities = simEntities;
  else {
    const known = (await dbQuery("SELECT name FROM hearth_world WHERE session=? AND status='active' AND kind!='meta' ORDER BY importance DESC LIMIT 40", [sess])).map((r) => r.name);
    entities = await chronicle(playerText, gmText, known);
  }
  let added = 0; for (const e of entities) { if (await upsertEntity(e, gmTurnId, sess)) added++; }
  // showdown
  const sd = computeShowdown({ allTurns: [...allTurns, { content: gmText }], recalledTokens, actionText: action, gmText });
  await dbExec('INSERT INTO hearth_ledger (session, turn_id, turn_no, naive_tokens, btl_tokens, tokens_saved, cost_naive, cost_btl, naive_context, btl_context, breakdown, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
    [sess, gmTurnId, (allTurns.length + 1), sd.naive_tokens, sd.btl_tokens, sd.tokens_saved, sd.cost_naive, sd.cost_btl, sd.naive_context, sd.btl_context, JSON.stringify(sd.breakdown), nowISO()]);
  return { showdown: sd, added, choices, cleanText: gmText, quest: questUpdate };
}

// ──────────────────────────────────────────────────────────────────────────────
// ROUTES
// ──────────────────────────────────────────────────────────────────────────────
app.get('/api/status', (req, res) => {
  const note = PROVIDER.mode === 'live' ? 'Connected to the BTL Runtime.'
    : PROVIDER.mode === 'preview' ? `Preview via ${PREVIEW_BASE} — real GM. Set BTL_API_KEY for the BTL Runtime.`
    : 'Simulation mode — built-in GM. Set OPENROUTER_API_KEY (preview) or BTL_API_KEY (live) for a real LLM game master.';
  res.json({ mode: PROVIDER.mode, label: PROVIDER.label, model: PROVIDER.model, note, art_enabled: ART_ENABLED, art_provider: IMG_PROVIDER, art_model: IMG.model, genres: Object.fromEntries(Object.entries(GENRES).map(([k, v]) => [k, v.title])) });
});

app.get('/api/state', async (req, res) => {
  try {
    const sess = sid(req);
    const turns = await dbQuery('SELECT id, role, content, retrieval, choices, created_at FROM hearth_turns WHERE session=? ORDER BY id ASC LIMIT 400', [sess]);
    const world = await dbQuery("SELECT id, name, kind, detail, pinned, importance, status, portrait FROM hearth_world WHERE session=? AND kind!='meta' AND status!='gone' ORDER BY pinned DESC, importance DESC, updated_at DESC LIMIT 300", [sess]);
    const ledger = await dbQuery('SELECT turn_no, naive_tokens, btl_tokens, tokens_saved, cost_naive, cost_btl, naive_context, btl_context FROM hearth_ledger WHERE session=? ORDER BY id ASC LIMIT 400', [sess]);
    const agg = (await dbQuery('SELECT COUNT(*) n, COALESCE(SUM(tokens_saved),0) tokens_saved, COALESCE(SUM(cost_naive),0) cost_naive, COALESCE(SUM(cost_btl),0) cost_btl FROM hearth_ledger WHERE session=?', [sess]))[0] || {};
    const started = turns.length > 0;
    const quest = await getQuest(sess);
    if (quest) {   // attach item art to inventory by matching world items
      for (const it of quest.inventory) {
        const m = world.find((w) => w.kind === 'item' && w.portrait && sameEntity(w.name, it.name));
        if (m) it.portrait = m.portrait;
      }
    }
    res.json({ started, genre: await currentGenre(sess), turns, world, ledger, agg, quest, mode: PROVIDER.mode });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/new-game', async (req, res) => {
  try {
    const genreKey = GENRES[req.body.genre] ? req.body.genre : 'fantasy';
    const g = await startGame(genreKey, sid(req));
    res.json({ ok: true, ...g, genre: genreKey });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Robust live GM generation: stream once; on failure retry via non-streaming
// (with backoff for 429/500). Returns text, or '' if every attempt failed.
async function liveGM(messages, send) {
  try {
    let t = '';
    for await (const d of providerChatStream(messages, { model: ANSWER_MODEL })) { t += d; send('delta', { t: d }); }
    if (t.trim()) return t;
  } catch (e) { console.error('GM stream attempt failed:', e.message); }
  // clear whatever partial text the client showed, then retry non-streaming
  send('reset', {});
  for (let i = 0; i < 2; i++) {
    try {
      const out = await providerChat(messages, { model: ANSWER_MODEL, maxTokens: 600 });
      if (out.text && out.text.trim()) {
        for (const w of out.text.split(/(\s+)/)) { send('delta', { t: w }); await sleep(6); }
        return out.text;
      }
    } catch (e) { console.error(`GM retry ${i + 1} failed:`, e.message); await sleep(500 * (i + 1)); }
  }
  return '';
}

app.post('/api/act/stream', async (req, res) => {
  const action = String(req.body.action || '').slice(0, 1000).trim();
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  try {
    if (!action) { send('error', { error: 'empty action' }); return res.end(); }
    const sess = sid(req);
    const turn = await prepareTurn(action, sess);
    send('meta', { trace: turn.trace });

    let gmText = '';
    let simEntities = null;
    if (REAL) {
      // Live mode: try streaming, then fall back to NON-streaming retries (more
      // reliable against transient gateway 500s). NEVER substitute the sim GM in
      // live mode — a canned, unrelated reply is worse than an honest retry.
      gmText = await liveGM(turn.messages, send);
      if (!gmText) {
        await dbExec('DELETE FROM hearth_turns WHERE id=?', [turn.playerTurnId]);  // undo the dangling player turn
        send('error', { error: 'The game master lost the thread for a moment (connection hiccup). Try that action again.' });
        return res.end();
      }
    } else {
      const sg = simGM(action, turn.recalled.used, turn.genreKey, turn.turnNo); gmText = sg.text; simEntities = sg.entities;
      for (const w of gmText.split(/(\s+)/)) { send('delta', { t: w }); await sleep(10); }
    }

    const fin = await finalizeTurn({ allTurns: turn.allTurns, recalledTokens: turn.recalledTokens, action, gmText, trace: turn.trace, playerText: action, simEntities, recalled: turn.recalled.used, sess });
    send('done', { showdown: fin.showdown, added: fin.added, choices: fin.choices, reply: fin.cleanText, quest: fin.quest });
    res.end();
  } catch (e) { console.error('act error', e); send('error', { error: e.message }); res.end(); }
});

app.get('/api/world', async (req, res) => {
  try { res.json(await dbQuery("SELECT id, name, kind, detail, pinned, importance, status, portrait FROM hearth_world WHERE session=? AND kind!='meta' AND status!='gone' ORDER BY pinned DESC, importance DESC, updated_at DESC LIMIT 300", [sid(req)])); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/world/:id', async (req, res) => {
  try {
    const { id } = req.params; const { action, detail, name } = req.body;
    if (action === 'pin') await dbExec('UPDATE hearth_world SET pinned=1, updated_at=? WHERE id=?', [nowISO(), id]);
    else if (action === 'unpin') await dbExec('UPDATE hearth_world SET pinned=0, updated_at=? WHERE id=?', [nowISO(), id]);
    else if (action === 'forget') await dbExec("UPDATE hearth_world SET status='gone', updated_at=? WHERE id=?", [nowISO(), id]);
    else if (action === 'edit') await dbExec('UPDATE hearth_world SET name=COALESCE(?,name), detail=COALESCE(?,detail), importance=1.0, updated_at=? WHERE id=?', [name || null, detail || null, nowISO(), id]);
    else return res.status(400).json({ error: 'unknown action' });
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/savings-card.png', async (req, res) => {
  try {
    const sess = sid(req);
    const agg = (await dbQuery('SELECT COUNT(*) n, COALESCE(SUM(tokens_saved),0) tokens_saved, COALESCE(SUM(cost_naive),0) cost_naive, COALESCE(SUM(cost_btl),0) cost_btl FROM hearth_ledger WHERE session=?', [sess]))[0] || {};
    const genreKey = await currentGenre(sess); const title = (GENRES[genreKey] || GENRES.fantasy).title;
    const saved = Math.max(0, (agg.cost_naive || 0) - (agg.cost_btl || 0));
    const pct = agg.cost_naive > 0 ? Math.round((saved / agg.cost_naive) * 100) : 0;
    const png = await renderSavingsCard({ tokensSaved: agg.tokens_saved, costSaved: saved, costNaive: agg.cost_naive, pct, calls: agg.n, mode: PROVIDER.mode, title });
    res.set('Content-Type', 'image/png'); res.set('Cache-Control', 'no-store'); res.send(png);
  } catch (e) { console.error('card failed', e); res.status(500).json({ error: e.message }); }
});

// ── Portrait generation (lazy, cached forever) ──
const GENRE_FLAVOR = {
  fantasy: 'medieval dark-fantasy village, torchlight and storm',
  space: 'sci-fi derelict spaceship interior, cold blue emergency lighting',
  noir: '1940s rain-soaked noir city, moody shadows and neon',
};
function portraitPrompt(ent, genre) {
  const style = 'Pixel art, 16-bit SNES JRPG style, crisp visible pixels, limited retro palette, dark simple background, sharp, no text, no words, no watermark, no border.';
  const flavor = GENRE_FLAVOR[genre] || GENRE_FLAVOR.fantasy;
  const d = ent.detail ? ` (${ent.detail})` : '';
  if (ent.kind === 'location') return `${style} An establishing scene of ${ent.name}${d}. Setting: ${flavor}. Wide environment shot, atmospheric.`;
  if (ent.kind === 'item') return `${style} A single game item icon: ${ent.name}${d}, centered on a plain dark background. Setting flavor: ${flavor}.`;
  return `${style} A character portrait, centered head-and-shoulders bust: ${ent.name}${d}. Setting: ${flavor}. Expressive face, game NPC portrait.`;
}
const slug = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48);
function portraitFile(ent, genre) { return `${genre}_${ent.kind}_${slug(ent.name)}.png`; }  // stable across games -> reused, saves credits

async function generatePortrait(ent, genre) {
  const fname = portraitFile(ent, genre);
  const fpath = path.join(PORTRAIT_DIR, fname);
  if (fs.existsSync(fpath)) return `portraits/${fname}`;   // already generated for this name/genre
  fs.writeFileSync(fpath, await callImage(portraitPrompt(ent, genre), 256, 256));
  return `portraits/${fname}`;
}

// Wide establishing shot of a location — a cinematic scene banner.
function scenePrompt(loc, genre) {
  const flavor = GENRE_FLAVOR[genre] || GENRE_FLAVOR.fantasy;
  return `Wide cinematic establishing shot, pixel art, 16-bit SNES JRPG style, crisp visible pixels, limited retro palette, atmospheric, moody lighting, NO characters in focus, NO text, no watermark. Location: ${loc}. Setting: ${flavor}. A landscape/environment scene the player is standing in.`;
}
async function generateScene(loc, genre) {
  const fname = `${genre}_${slug(loc)}.png`;
  const fpath = path.join(SCENE_DIR, fname);
  if (fs.existsSync(fpath)) return `scenes/${fname}`;
  fs.writeFileSync(fpath, await callImage(scenePrompt(loc, genre), 768, 320));
  return `scenes/${fname}`;
}

// A bespoke climax tableau for a won campaign (unique per session/playthrough).
async function generateVictory(sess, quest, genre) {
  const fname = `${slug(sess)}.png`;
  const fpath = path.join(VICTORY_DIR, fname);
  const flavor = GENRE_FLAVOR[genre] || GENRE_FLAVOR.fantasy;
  const items = (quest.inventory || []).slice(0, 3).map((i) => i.name).join(', ');
  const prompt = `Epic wide cinematic key-art, pixel art, 16-bit SNES JRPG style, crisp visible pixels, rich palette, dramatic triumphant lighting, no text, no watermark. Depict the climactic victory of this quest: "${quest.goal}". Setting: ${flavor}.${items ? ` Featuring: ${items}.` : ''} A heroic finale tableau.`;
  fs.writeFileSync(fpath, await callImage(prompt, 768, 384));
  return `victory/${fname}`;
}

// Lazy portrait endpoint: returns cached url, or generates once and caches.
app.get('/api/portrait/:id', async (req, res) => {
  try {
    const id = req.params.id;
    const rows = await dbQuery('SELECT id, name, kind, detail, portrait FROM hearth_world WHERE id=? LIMIT 1', [id]);
    const ent = rows[0];
    if (!ent) return res.status(404).json({ error: 'not found' });
    if (ent.portrait) return res.json({ url: ent.portrait, cached: true });
    if (!ART_ENABLED) return res.json({ skip: true, reason: 'no image key' });
    if (_artOutOfCredits) return res.json({ skip: true, reason: 'credits' });
    if (!ART_KINDS.has(ent.kind)) return res.json({ skip: true, reason: 'kind uses emblem' });
    if (_artInFlight.has(String(id))) return res.json({ pending: true });
    _artInFlight.add(String(id));
    try {
      const genre = await currentGenre(sid(req));
      const url = await generatePortrait(ent, genre);
      await dbExec('UPDATE hearth_world SET portrait=? WHERE id=?', [url, id]);
      res.json({ url });
    } catch (e) {
      if (/402|credit/i.test(e.message)) { _artOutOfCredits = true; console.error('portrait: OpenRouter credits exhausted — pausing art generation'); return res.json({ skip: true, reason: 'credits' }); }
      throw e;
    } finally { _artInFlight.delete(String(id)); }
  } catch (e) { console.error('portrait', e.message); res.status(500).json({ error: e.message }); }
});

// Scene banner — a wide establishing shot of the given location, cached by name+genre.
app.get('/api/scene', async (req, res) => {
  try {
    const loc = String(req.query.loc || '').trim();
    if (!loc) return res.json({ skip: true, reason: 'no location' });
    if (!ART_ENABLED || _artOutOfCredits) return res.json({ skip: true, reason: 'art off' });
    const genre = await currentGenre(sid(req));
    const key = `scene:${genre}:${slug(loc)}`;
    if (_artInFlight.has(key)) return res.json({ pending: true });
    _artInFlight.add(key);
    try { res.json({ url: await generateScene(loc, genre), loc }); }
    catch (e) { if (/402|credit/i.test(e.message)) { _artOutOfCredits = true; return res.json({ skip: true, reason: 'credits' }); } throw e; }
    finally { _artInFlight.delete(key); }
  } catch (e) { console.error('scene', e.message); res.status(500).json({ error: e.message }); }
});

// Victory tableau — a bespoke climax image for a won campaign, cached per session.
app.get('/api/victory-image', async (req, res) => {
  try {
    const sess = sid(req);
    const quest = await getQuest(sess);
    if (!quest) return res.json({ skip: true, reason: 'no quest' });
    if (quest.victory_image) return res.json({ url: quest.victory_image, cached: true });
    if (!ART_ENABLED || _artOutOfCredits) return res.json({ skip: true, reason: 'art off' });
    const key = `victory:${sess}`;
    if (_artInFlight.has(key)) return res.json({ pending: true });
    _artInFlight.add(key);
    try {
      const url = await generateVictory(sess, quest, await currentGenre(sess));
      quest.victory_image = url; await saveQuest(sess, quest);
      res.json({ url });
    } catch (e) { if (/402|credit/i.test(e.message)) { _artOutOfCredits = true; return res.json({ skip: true, reason: 'credits' }); } throw e; }
    finally { _artInFlight.delete(key); }
  } catch (e) { console.error('victory-image', e.message); res.status(500).json({ error: e.message }); }
});

app.get('/api/usage-summary', async (req, res) => {
  if (!LIVE) return res.json({ available: false, mode: PROVIDER.mode });
  try { const r = await fetch(`${BTL_BASE}/usage/summary`, { headers: { Authorization: `Bearer ${BTL_KEY}` } }); if (!r.ok) return res.json({ available: false, status: r.status }); res.json({ available: true, summary: await r.json() }); }
  catch (e) { res.json({ available: false, error: e.message }); }
});

// Diagnostic: list models the current provider exposes + a one-shot connectivity
// probe. Lets us confirm the right model slug once a real key is set. Never
// returns the key. (Read-only; safe to expose.)
app.get('/api/models', async (req, res) => {
  const out = { mode: PROVIDER.mode, base: PROVIDER.base, configured_model: PROVIDER.model, has_key: REAL };
  if (!REAL) return res.json({ ...out, note: 'no key set — simulation mode' });
  try {
    const r = await fetch(`${PROVIDER.base}/models`, { headers: { Authorization: `Bearer ${PROVIDER.key}` } });
    out.models_status = r.status;
    if (r.ok) { const j = await r.json(); out.models = (j.data || j.models || j || []).map((m) => m.id || m.name || m).slice(0, 60); }
    else out.models_error = (await r.text()).slice(0, 300);
  } catch (e) { out.models_error = e.message; }
  res.json(out);
});

// Image-model probe — test a candidate image model/provider in one call (used to
// verify BTL's image model the moment they enable it, then flip IMG_PROVIDER).
// e.g. GET /api/img-probe?provider=btl&model=btl-image
app.get('/api/img-probe', async (req, res) => {
  const model = req.query.model;
  const provider = req.query.provider || IMG_PROVIDER;
  if (!model) return res.json({ error: 'pass ?model=<slug> (&provider=btl|openrouter)' });
  const url = provider === 'btl' ? `${BTL_BASE}/chat/completions` : 'https://openrouter.ai/api/v1/chat/completions';
  const key = provider === 'btl' ? BTL_KEY : OR_KEY;
  try {
    const r = await fetch(url, { method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, modalities: ['image', 'text'], max_tokens: 4096, messages: [{ role: 'user', content: 'A tiny 16-bit pixel-art sword icon on black. No text.' }] }) });
    const status = r.status;
    if (!r.ok) return res.json({ provider, model, status, ok: false, body: (await r.text()).slice(0, 300) });
    const j = await r.json();
    const m = j.choices?.[0]?.message || {};
    const hasImg = Boolean(m.images?.[0]?.image_url?.url || m.images?.[0]?.url || j.data?.[0]?.b64_json);
    res.json({ provider, model, status, ok: true, hasImg, keys: Object.keys(m) });
  } catch (e) { res.json({ provider, model, error: e.message }); }
});

app.post('/api/reset', async (req, res) => {
  try { const sess = sid(req); await dbExec('DELETE FROM hearth_ledger WHERE session=?', [sess]); await dbExec('DELETE FROM hearth_turns WHERE session=?', [sess]); await dbExec('DELETE FROM hearth_world WHERE session=?', [sess]); await dbExec('DELETE FROM hearth_quest WHERE session=?', [sess]); res.json({ ok: true }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

app.use(express.static(path.join(__dirname, 'public')));
app.listen(PORT, () => console.log(`Hearth on ${PORT} — mode=${PROVIDER.mode}`));
