import { createRequire } from 'module';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const satori = require(path.join(__dirname, 'node_modules', 'satori')).default;
const { Resvg } = require(path.join(__dirname, 'node_modules', '@resvg/resvg-js'));

const reg = ['/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf', '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf'];
const bld = ['/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf', '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf'];
let font, bold;
for (const f of reg) { try { font = fs.readFileSync(f); break; } catch {} }
for (const f of bld) { try { bold = fs.readFileSync(f); break; } catch {} }
if (!bold) bold = font;

const div = (style, children) => ({ type: 'div', props: { style, children } });
const txt = (style, s) => ({ type: 'div', props: { style: { display: 'flex', ...style }, children: s } });
const W = 1920, H = 1080;
const BG = 'linear-gradient(140deg, #140a06 0%, #3a1808 48%, #0a0705 100%)';
const TOKEN = 'E54u2LpWSNZ5LqLitetfw7Ajc7t4phCPHCJuJVRPpump';
// $BTHEORY token footer, pinned to the bottom of the card
const tokenFooter = () => div({ position: 'absolute', bottom: '42px', left: '0', width: `${W}px`, display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '4px' }, [
  txt({ fontSize: '22px', fontWeight: 700, color: '#ffce54', letterSpacing: '.5px' }, '$BTHEORY Token on Solana'),
  txt({ fontSize: '20px', color: '#b08d6a' }, TOKEN),
]);

// ── Title card ──
const title = div({
  width: `${W}px`, height: `${H}px`, display: 'flex', flexDirection: 'column', position: 'relative',
  alignItems: 'center', justifyContent: 'center', gap: '10px', background: BG, fontFamily: 'sans', color: '#f3ead9',
}, [
  div({ width: '150px', height: '150px', borderRadius: '40px', display: 'flex', marginBottom: '30px',
    background: 'radial-gradient(circle at 50% 35%, #ffd166, #ff8a3d 60%, #7a2e0e)', boxShadow: '0 0 90px rgba(255,138,61,.6)' }, []),
  txt({ fontSize: '150px', fontWeight: 700, letterSpacing: '-4px' }, 'Hearth'),
  txt({ fontSize: '44px', color: '#c2a584', marginTop: '4px' }, 'an AI game master that never forgets'),
  div({ display: 'flex', alignItems: 'center', gap: '16px', marginTop: '54px' }, [
    div({ width: '16px', height: '16px', borderRadius: '50%', background: '#ffce54', display: 'flex' }, []),
    txt({ fontSize: '30px', color: '#ff8a3d' }, 'Powered by the BTL Runtime'),
  ]),
  tokenFooter(),
]);

// ── End card ──
const end = div({
  width: `${W}px`, height: `${H}px`, display: 'flex', flexDirection: 'column', position: 'relative',
  alignItems: 'center', justifyContent: 'center', gap: '14px', background: BG, fontFamily: 'sans', color: '#f3ead9', padding: '80px',
}, [
  txt({ fontSize: '120px', fontWeight: 700, letterSpacing: '-3px' }, 'Hearth'),
  txt({ fontSize: '52px', color: '#f3ead9', marginTop: '6px' }, 'Memory as gameplay.'),
  txt({ fontSize: '34px', color: '#ff8a3d', marginTop: '10px' }, 'Powered end-to-end by the BTL Runtime'),
  txt({ fontSize: '26px', color: '#b08d6a', marginTop: '28px', maxWidth: '1300px', textAlign: 'center' },
    'DeepSeek narrates · GPT-4o-mini referees · Gemini paints — one OpenAI-compatible gateway'),
  txt({ fontSize: '25px', color: '#d9b892', marginTop: '46px' }, 'build-892d9a9abdfd606cb6b7bba8.emblem.build/pub/bad_theory_labs/hearth/'),
  txt({ fontSize: '20px', color: '#8a6a4a', marginTop: '10px' }, 'Bad Theory Labs Hackathon · 2026'),
  tokenFooter(),
]);

const fonts = [{ name: 'sans', data: font, weight: 400, style: 'normal' }, { name: 'sans', data: bold, weight: 700, style: 'normal' }];
for (const [node, name] of [[title, 'title-card.png'], [end, 'end-card.png']]) {
  const svg = await satori(node, { width: W, height: H, fonts });
  fs.writeFileSync(path.join(__dirname, 'public', name), new Resvg(svg, { fitTo: { mode: 'width', value: W } }).render().asPng());
  console.log('wrote', name);
}
