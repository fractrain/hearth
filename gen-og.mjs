import { createRequire } from 'module';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { execSync } from 'child_process';
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const satori = require(path.join(__dirname, 'node_modules', 'satori')).default;
const { Resvg } = require(path.join(__dirname, 'node_modules', '@resvg/resvg-js'));

const fonts = ['/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf', '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf'];
const boldF = ['/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf', '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf'];
let font, bold;
for (const f of fonts) { try { font = fs.readFileSync(f); break; } catch {} }
for (const f of boldF) { try { bold = fs.readFileSync(f); break; } catch {} }
if (!bold) bold = font;

const div = (style, children) => ({ type: 'div', props: { style, children } });
const txt = (style, s) => ({ type: 'div', props: { style: { display: 'flex', ...style }, children: s } });

const node = div({
  width: '1200px', height: '630px', display: 'flex', flexDirection: 'column', justifyContent: 'space-between',
  padding: '70px', fontFamily: 'sans', color: '#f3ead9',
  background: 'linear-gradient(140deg, #140a06 0%, #38180a 48%, #0a0705 100%)',
}, [
  div({ display: 'flex', alignItems: 'center', gap: '20px' }, [
    div({ width: '64px', height: '64px', borderRadius: '18px', display: 'flex', background: 'radial-gradient(circle at 50% 35%, #ffd166, #ff8a3d 60%, #7a2e0e)' }, []),
    div({ display: 'flex', flexDirection: 'column' }, [
      txt({ fontSize: '40px', fontWeight: 700, letterSpacing: '-1px' }, 'Hearth'),
      txt({ fontSize: '20px', color: '#b08d6a' }, 'an AI game master that never forgets'),
    ]),
  ]),
  div({ display: 'flex', flexDirection: 'column', gap: '18px' }, [
    txt({ fontSize: '58px', fontWeight: 700, lineHeight: 1.05, letterSpacing: '-1.5px', maxWidth: '1000px' }, 'Play an infinite adventure. The GM remembers everything.'),
    txt({ fontSize: '25px', color: '#d9b892', maxWidth: '920px' }, 'Every NPC, item & quest is living memory you can see — and the BTL Runtime keeps each turn cheap while a naive client balloons.'),
  ]),
  div({ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }, [
    div({ display: 'flex', alignItems: 'center', gap: '13px' }, [
      div({ width: '13px', height: '13px', borderRadius: '50%', background: '#ffce54', display: 'flex' }, []),
      txt({ fontSize: '22px', color: '#ff8a3d' }, 'Powered by the BTL Runtime'),
    ]),
    txt({ fontSize: '20px', color: '#8a6a4a' }, 'Bad Theory Labs Hackathon · 2026'),
  ]),
]);

const svg = await satori(node, { width: 1200, height: 630, fonts: [{ name: 'sans', data: font, weight: 400, style: 'normal' }, { name: 'sans', data: bold, weight: 700, style: 'normal' }] });
fs.writeFileSync(path.join(__dirname, 'public', 'og.png'), new Resvg(svg, { fitTo: { mode: 'width', value: 1200 } }).render().asPng());
console.log('Wrote public/og.png');
