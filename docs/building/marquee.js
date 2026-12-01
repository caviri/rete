// The running line over the top bar: what this page is, then tips, in the page's language. It is always full of text: the same
// sequence is laid out as many times as the width needs, plus once more, and the line moves by exactly one sequence and starts
// again, so there is never a gap. Plain HTML and one CSS animation: nothing here touches the 3D render loop.
// Hovering or focusing the line pauses it; with reduced motion it stands still (the style sheet does both).
import { t } from './i18n.js';

const SPEED = 42;   // CSS pixels per second
const LINKS = { 'dotrete.io': 'https://dotrete.io', 'h4ck1ng.science': 'https://h4ck1ng.science' };

// English texts are the keys; the translations are in i18n/shell.js
const TIPS = [
  'Press F to walk through the house',
  'Press Space twice to fly',
  'In first person, keys 1 to 9 pick an instrument, Tab shows more',
  'Right-click anything for what it can do',
  'Press / to find any command',
  'Press X to free the mouse while you walk',
  'Hold Ctrl, ⌘ or C to crouch',
  'Press P to take a picture, Shift+P to draw on it',
  'The SPARQL tab can query the house, its services, the weather and the land together',
  'Move the day of the year and the trees follow the temperature',
  'Light the gas hob and watch the CO2 in the kitchen with the air meter',
  'Open the pool cover and walk in: you float, swim to the edge to climb out',
  'Click a tree: its card shows the room its roots need and what they reach',
  'Try a scenario: cut the power, empty a gas cylinder, trip a breaker',
  'G then Y opens the whole year as heat maps',
  'Hold L to name the places on the horizon',
  'Everything runs in your browser: there is no server behind this page',
];

const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
const link = name => { const a = el('a', null, name); a.href = LINKS[name]; a.target = '_blank'; a.rel = 'noopener'; return a; };
const dot = () => el('span', 'mq-dot', '·');

function sequence(hidden) {
  const u = el('span', 'mq-u'); if (hidden) u.setAttribute('aria-hidden', 'true');
  const intro = el('span', 'mq-i');
  intro.append(el('span', null, t('This is a project exploring a fully functional house and its systems using RDF, in')), link('dotrete.io'));
  u.append(intro, dot(), el('span', 'mq-i', t('This is a static semantic web app.')), dot(), link('h4ck1ng.science'), dot());
  for (const tip of TIPS) u.append(el('span', 'mq-i', t(tip)), dot());
  if (hidden) for (const a of u.querySelectorAll('a')) a.tabIndex = -1;   // one set of links for the keyboard
  return u;
}

function build() {
  const mq = document.getElementById('mq'), track = mq && mq.querySelector('.mq-t'); if (!track) return;
  track.textContent = ''; track.classList.add('mq-js');
  const first = sequence(false); track.append(first);
  const unit = first.getBoundingClientRect().width;
  if (!(unit > 0)) return;
  const n = Math.max(2, Math.ceil(mq.clientWidth / unit) + 1);
  for (let i = 1; i < n; i++) track.append(sequence(true));
  track.style.setProperty('--mq-unit', unit + 'px');
  track.style.setProperty('--mq-dur', (unit / SPEED).toFixed(2) + 's');
  mq.dataset.units = String(n);
}

let last = 0, timer = 0;
function rebuild() { const w = innerWidth; if (w === last) return; last = w; build(); }
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', rebuild, { once: true }); else rebuild();
addEventListener('resize', () => { clearTimeout(timer); timer = setTimeout(rebuild, 200); });
if (document.fonts && document.fonts.ready) document.fonts.ready.then(() => { last = 0; rebuild(); }).catch(() => {});   // the widths change when the font arrives

export { TIPS, build };
