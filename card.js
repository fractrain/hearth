/**
 * Hearth savings card — a real 1200×630 PNG of the campaign's BTL vs naive
 * showdown, so the Share button hands the user an actual image.
 * satori (JSX -> SVG) + resvg (SVG -> PNG). No browser, no network.
 */
const fs = require('fs');
let _satori = null, _Resvg = null, _font = null, _fontBold = null;

async function ensureDeps() {
  if (_satori) return;
  _satori = (await import('satori')).default;
  _Resvg = (await import('@resvg/resvg-js')).Resvg;
  const reg = ['/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf', '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf'];
  const bold = ['/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf', '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf'];
  for (const f of reg) { try { _font = fs.readFileSync(f); break; } catch {} }
  for (const f of bold) { try { _fontBold = fs.readFileSync(f); break; } catch {} }
  if (!_fontBold) _fontBold = _font;
  if (!_font) throw new Error('no font for card');
}
const div = (style, children) => ({ type: 'div', props: { style, children } });
const txt = (style, s) => ({ type: 'div', props: { style: { display: 'flex', ...style }, children: s } });

function buildNode({ tokensSaved, costSaved, costNaive, pct, calls, mode, title }) {
  const modeLabel = mode === 'live' ? 'Live · BTL Runtime' : mode === 'preview' ? 'Preview' : 'Simulation';
  return div({
    width: '1200px', height: '630px', display: 'flex', flexDirection: 'column', justifyContent: 'space-between',
    padding: '60px 70px', fontFamily: 'sans', color: '#f3ead9',
    background: 'linear-gradient(140deg, #120a06 0%, #2a1206 50%, #07080c 100%)',
  }, [
    div({ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }, [
      div({ display: 'flex', alignItems: 'center', gap: '18px' }, [
        div({ width: '56px', height: '56px', borderRadius: '16px', display: 'flex', background: 'linear-gradient(135deg,#ff8a3d,#ffd166)' }, []),
        div({ display: 'flex', flexDirection: 'column' }, [
          txt({ fontSize: '34px', fontWeight: 700, letterSpacing: '-1px' }, 'Hearth'),
          txt({ fontSize: '17px', color: '#b08d6a' }, 'an AI game master that never forgets'),
        ]),
      ]),
      txt({ fontSize: '17px', color: '#d9b892', border: '1px solid rgba(255,255,255,.15)', padding: '7px 15px', borderRadius: '999px' }, modeLabel),
    ]),
    div({ display: 'flex', flexDirection: 'column', gap: '4px' }, [
      txt({ fontSize: '23px', color: '#b08d6a' }, `My campaign — “${title || 'an adventure'}” — on the BTL Runtime saved`),
      div({ display: 'flex', alignItems: 'flex-end', gap: '24px' }, [
        txt({ fontSize: '120px', fontWeight: 700, lineHeight: 1, letterSpacing: '-4px', color: '#ffce54' }, Number(tokensSaved || 0).toLocaleString()),
        txt({ fontSize: '36px', color: '#8a6a4a', paddingBottom: '20px' }, 'tokens'),
      ]),
      txt({ fontSize: '28px', color: '#ff8a3d' }, `$${Number(costSaved || 0).toFixed(3)} saved · ${pct || 0}% cheaper than re-sending the whole story each turn`),
    ]),
    div({ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }, [
      div({ display: 'flex', alignItems: 'center', gap: '11px' }, [
        div({ width: '11px', height: '11px', borderRadius: '50%', background: '#ffce54', display: 'flex' }, []),
        txt({ fontSize: '19px', color: '#d9b892' }, `Powered by the BTL Runtime · across ${calls || 0} turns`),
      ]),
      txt({ fontSize: '17px', color: '#8a6a4a' }, 'badtheorylabs.com'),
    ]),
  ]);
}
async function renderSavingsCard(stats) {
  await ensureDeps();
  const svg = await _satori(buildNode(stats), { width: 1200, height: 630, fonts: [{ name: 'sans', data: _font, weight: 400, style: 'normal' }, { name: 'sans', data: _fontBold, weight: 700, style: 'normal' }] });
  return new _Resvg(svg, { fitTo: { mode: 'width', value: 1200 } }).render().asPng();
}
module.exports = { renderSavingsCard };
