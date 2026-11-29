#!/usr/bin/env node
/**
 * 100-Iteration Real Chromium Design Quality Optimizer for the Rufus Dashboard.
 *
 * Uses one persistent headless Chromium browser against http://127.0.0.1:4747 to:
 *   1. Accurately measure continuous design quality (0-100) across 9 perceptual + structural dimensions
 *      in Desktop Dark, Desktop Light, Interactive Wake-Scrubbing, and Mobile 390px.
 *   2. Propose concrete CSS design-token & layout improvements on src/dashboard/public/styles.css.
 *   3. Reload the live dashboard in Chromium, re-measure, and keep strictly improving changes.
 *   4. Repeat 100 times, logging every iteration to design-log.jsonl.
 */
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { chromium } = require('~/node_modules/playwright');

const URL = process.env.DASHBOARD_URL || 'http://127.0.0.1:4747';
const CSS_PATH = path.resolve('src/dashboard/public/styles.css');
const LOG_PATH = process.env.LOG_FILE || path.resolve('scripts/design-iterations.jsonl');
const ITERATIONS = Number(process.env.ITERATIONS || 100);

function blend(fg, bg) {
  const a = fg.a;
  return { r: fg.r * a + bg.r * (1 - a), g: fg.g * a + bg.g * (1 - a), b: fg.b * a + bg.b * (1 - a), a: 1 };
}
function relLum({ r, g, b }) {
  const c = [r, g, b].map((v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
}
function contrast(c1, c2) {
  const l1 = relLum(c1);
  const l2 = relLum(c2);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}
function sat({ r, g, b }) {
  const max = Math.max(r, g, b) / 255;
  const min = Math.min(r, g, b) / 255;
  return max === 0 ? 0 : (max - min) / max;
}
function hexToRgb(h) {
  const n = parseInt(h.slice(1), 16);
  return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
}
function rgbToHex({ r, g, b }) {
  const c = (v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0').toUpperCase();
  return `#${c(r)}${c(g)}${c(b)}`;
}
function shiftHex(hex, delta) {
  const { r, g, b } = hexToRgb(hex);
  return rgbToHex({ r: r + delta, g: g + delta, b: b + delta });
}

async function auditPage(page) {
  return await page.evaluate(() => {
    const parseRgb = (str) => {
      if (!str || str === 'transparent' || str === 'none') return null;
      const m = str.match(/rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,\s/]+([\d.]+))?\s*\)/);
      if (!m) return null;
      return { r: +m[1], g: +m[2], b: +m[3], a: m[4] === undefined ? 1 : +m[4] };
    };
    const effBg = (el) => {
      const layers = [];
      let cur = el;
      while (cur && cur.nodeType === 1) {
        const bg = parseRgb(getComputedStyle(cur).backgroundColor);
        if (bg && bg.a > 0) layers.push(bg);
        if (bg && bg.a >= 0.99) break;
        cur = cur.parentElement;
      }
      let out = { r: 26, g: 26, b: 26, a: 1 };
      for (let i = layers.length - 1; i >= 0; i--) {
        const l = layers[i];
        out = { r: l.r * l.a + out.r * (1 - l.a), g: l.g * l.a + out.g * (1 - l.a), b: l.b * l.a + out.b * (1 - l.a), a: 1 };
      }
      return out;
    };
    const vis = (el) => {
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) return false;
      const st = getComputedStyle(el);
      return st.visibility !== 'hidden' && st.display !== 'none' && Number(st.opacity) > 0.05;
    };

    const textSamples = [];
    const rawLeaks = [];
    const rawRe = /\b(?:gap_[a-z0-9]{6,12}|watch_[0-9a-f]{6,12}|job_[0-9a-f]{6,16}|wake_[0-9a-f]{6,16}|\/Users\/[a-zA-Z0-9._-]+\/|[a-z]+\.(?:recent|today|reply|tidy|send|read_chat|write|list|search|status|upgrade|run|thread|inspect))\b/;
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      const txt = node.textContent.trim();
      if (!txt) continue;
      const el = node.parentElement;
      if (!el || !vis(el) || el.closest('svg')) continue;
      const st = getComputedStyle(el);
      const fg = parseRgb(st.color);
      const bg = effBg(el);
      const fs = parseFloat(st.fontSize);
      const fw = parseInt(st.fontWeight, 10) || 400;
      if (fg && bg) textSamples.push({ fg, bg, fs, fw, cls: el.className || '' });
      if (rawRe.test(txt)) rawLeaks.push(txt.slice(0, 50));
    }

    // Surface ramp
    const rootStyle = getComputedStyle(document.documentElement);
    const surfaces = ['--shell', '--bg', '--card', '--surface', '--surface-hover'].map((v) => {
      const d = document.createElement('div');
      d.style.color = `var(${v})`;
      document.body.append(d);
      const rgb = parseRgb(getComputedStyle(d).color);
      d.remove();
      return { name: v, rgb };
    });

    // 4px grid & nested radii
    let offGrid = 0;
    for (const el of document.querySelectorAll('.rail-inner, .page, .hero, .metric-chip, .model-card, .card-bar, .timeline-dock, .panel, .panel-head, .panel-subbar, .panel-body, .row-card')) {
      if (!vis(el)) continue;
      const st = getComputedStyle(el);
      for (const p of ['paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft', 'gap']) {
        const val = parseFloat(st[p]);
        if (Number.isFinite(val) && val > 0 && val % 4 !== 0) offGrid++;
      }
    }
    const cardR = parseFloat(getComputedStyle(document.querySelector('.model-card')).borderRadius) || 0;
    const rowR = parseFloat(getComputedStyle(document.querySelector('.row-card') || document.body).borderRadius) || 0;
    const panelPad = parseFloat(getComputedStyle(document.querySelector('.panel-body')).paddingTop) || 0;
    const nestedRadiusErr = Math.abs((cardR - panelPad) - rowR);

    // SVG precision + internal vertical padding symmetry
    let svgErrors = 0;
    let svgSymErr = 0;
    let svgNodes = 0;
    const svgTextSamples = [];
    const svg = document.querySelector('#plateSvg');
    const hasArrows = (svg?.querySelectorAll('marker').length || 0) > 0;
    if (svg) {
      for (const g of svg.querySelectorAll('.svg-node')) {
        const box = g.querySelector('.n-box');
        if (!box) continue;
        svgNodes++;
        const br = box.getBoundingClientRect();
        const bfill = parseRgb(getComputedStyle(box).fill);
        const texts = [...g.querySelectorAll('text')];
        let minTop = Infinity, minBot = Infinity;
        for (const t of texts) {
          const tr = t.getBoundingClientRect();
          const txt = t.textContent.trim();
          const fill = parseRgb(getComputedStyle(t).fill);
          const fs = parseFloat(getComputedStyle(t).fontSize);
          if (fill && bfill) svgTextSamples.push({ fg: fill, bg: bfill, fs });
          if (txt.endsWith('…')) svgErrors++;
          if (tr.right > br.right - 6 || tr.bottom > br.bottom - 4 || tr.left < br.left + 6) svgErrors++;
          minTop = Math.min(minTop, tr.top - br.top);
          minBot = Math.min(minBot, br.bottom - tr.bottom);
        }
        if (Number.isFinite(minTop) && Number.isFinite(minBot)) {
          svgSymErr += Math.abs(minTop - minBot);
        }
      }
    }

    // Timeline bars & collisions
    const bars = [...document.querySelectorAll('.tl-bar')].map((b) => b.getBoundingClientRect()).sort((a, b) => a.left - b.left);
    let collisions = 0;
    for (let i = 1; i < bars.length; i++) if (bars[i].left < bars[i - 1].right - 0.5) collisions++;
    const legendCount = document.querySelectorAll('.timeline-legend .leg').length;

    // Typography & badge spam
    const heroFs = parseFloat(getComputedStyle(document.querySelector('.hero-title')).fontSize) || 14;
    const h2Fs = parseFloat(getComputedStyle(document.querySelector('.panel-head h2')).fontSize) || 14;
    const bodyFs = parseFloat(getComputedStyle(document.body).fontSize) || 14;
    const bodyLh = parseFloat(getComputedStyle(document.body).lineHeight) / bodyFs;
    const repeatedTags = document.querySelectorAll('.panel-body .tag').length;

    // Layout
    const docH = document.documentElement.scrollHeight;
    const docW = document.documentElement.scrollWidth;
    const vpW = window.innerWidth;
    const tlBottom = document.querySelector('#timelineTrack')?.getBoundingClientRect().bottom || 0;
    const p1 = document.querySelector('#needsSec')?.getBoundingClientRect();
    const p2 = document.querySelector('#rightPanel')?.getBoundingClientRect();
    const bottomDiff = p1 && p2 ? Math.abs(p1.bottom - p2.bottom) : 0;

    return {
      textSamples, svgTextSamples, rawLeaks, surfaces, offGrid, nestedRadiusErr,
      svgErrors, svgSymErr: svgNodes ? svgSymErr / svgNodes : 0, hasArrows,
      barCount: bars.length, collisions, legendCount,
      heroFs, h2Fs, bodyFs, bodyLh, repeatedTags, docH, docW, vpW, tlBottom, bottomDiff,
    };
  });
}

async function scoreDashboard(desktopPage, mobilePage, testInteraction = false) {
  await desktopPage.reload({ waitUntil: 'domcontentloaded' });
  await desktopPage.waitForSelector('.svg-node', { timeout: 4000 });
  await desktopPage.waitForSelector('.tl-bar', { timeout: 4000 });

  const dark = await auditPage(desktopPage);

  // Switch to light and audit
  await desktopPage.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'));
  const light = await auditPage(desktopPage);
  await desktopPage.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));

  // 1. Contrast Headroom & Hierarchy (15)
  let sContrast = 15;
  let darkLow = 0, lightLow = 0, primSum = 0, primN = 0, secSum = 0, secN = 0, mutSum = 0, mutN = 0;
  for (const s of [...dark.textSamples, ...dark.svgTextSamples]) {
    const cr = contrast(blend(s.fg, s.bg), s.bg);
    if (cr < (s.fs >= 14 ? 4.5 : 3.5)) darkLow++;
    if (s.cls?.includes('row-title') || s.cls?.includes('hero-title')) { primSum += cr; primN++; }
    else if (s.cls?.includes('row-sub') || s.cls?.includes('hero-sub')) { secSum += cr; secN++; }
    else if (s.cls?.includes('row-time') || s.cls?.includes('m-label')) { mutSum += cr; mutN++; }
  }
  for (const s of [...light.textSamples, ...light.svgTextSamples]) {
    const cr = contrast(blend(s.fg, s.bg), s.bg);
    if (cr < (s.fs >= 14 ? 4.5 : 3.5)) lightLow++;
  }
  sContrast -= Math.min(7, darkLow * 0.45);
  sContrast -= Math.min(5, lightLow * 0.35);
  // Reward ideal perceptual hierarchy separation: primary > secondary > muted cleanly
  const primAvg = primN ? primSum / primN : 12;
  const secAvg = secN ? secSum / secN : 8;
  const mutAvg = mutN ? mutSum / mutN : 5;
  // Ideal: prim ~12-15, sec ~7.5-9.5, mut ~4.8-6.2
  sContrast -= Math.min(1.2, Math.abs(primAvg - 13.2) * 0.12);
  sContrast -= Math.min(1.0, Math.abs(secAvg - 8.4) * 0.18);
  sContrast -= Math.min(0.8, Math.abs(mutAvg - 5.4) * 0.22);

  // 2. Surface Ramp Harmony & Grok-Bot Neutrality (12)
  let sRamp = 12;
  const calcRamp = (surfs) => {
    let pen = 0;
    const lums = surfs.map((x) => (x.rgb ? (0.299 * x.rgb.r + 0.587 * x.rgb.g + 0.114 * x.rgb.b) : 0));
    for (const x of surfs) if (x.rgb && sat(x.rgb) > 0.10) pen += (sat(x.rgb) - 0.10) * 15;
    // Ideal step between consecutive dark surfaces: ~8-12 brightness units (smooth matte charcoal!)
    for (let i = 1; i < lums.length; i++) {
      const diff = Math.abs(lums[i] - lums[i - 1]);
      if (diff < 5) pen += (5 - diff) * 0.25;
      else if (diff > 16) pen += (diff - 16) * 0.12;
    }
    return pen;
  };
  sRamp -= Math.min(6, calcRamp(dark.surfaces));
  sRamp -= Math.min(6, calcRamp(light.surfaces));

  // 3. 4px Grid & Nested Corner-Radius Math (10)
  let sSpacing = 10;
  sSpacing -= Math.min(6, dark.offGrid * 0.25);
  sSpacing -= Math.min(2.5, dark.nestedRadiusErr * 0.45);
  sSpacing -= Math.min(1.5, dark.bottomDiff * 0.5);

  // 4. SVG Diagram Precision & Symmetry (15)
  let sDiagram = 15;
  if (!dark.hasArrows) sDiagram -= 3;
  sDiagram -= Math.min(8, dark.svgErrors * 2);
  sDiagram -= Math.min(4, Math.max(0, dark.svgSymErr - 4) * 0.18);

  // 5. Timeline Readability (12)
  let sTimeline = 12;
  if (dark.barCount === 0) sTimeline -= 8;
  sTimeline -= Math.min(6, dark.collisions * 0.4);
  if (dark.legendCount < 4) sTimeline -= 2;

  // 6. Typography Scale & Copy Hygiene (10)
  let sType = 10;
  const heroRatio = dark.heroFs / dark.bodyFs;
  sType -= Math.min(2, Math.abs(heroRatio - 1.72) * 2.5);
  sType -= Math.min(1.5, Math.abs(dark.bodyLh - 1.48) * 6);
  sType -= Math.min(4, dark.rawLeaks.length * 1.5);
  sType -= Math.min(2.5, Math.max(0, dark.repeatedTags - 2) * 0.35);

  // 7. Interactive Coupling (10)
  let sCoupling = 10;
  if (testInteraction) {
    const bar = desktopPage.locator('.tl-bar').last();
    if ((await bar.count()) > 0) {
      await bar.click();
      await desktopPage.waitForTimeout(80);
      const lit = await desktopPage.locator('.svg-node.lit, .svg-node.lit-mint, .svg-node.lit-coral, .svg-node.lit-sky').count();
      const sw = await desktopPage.locator('#selectedWake').isVisible();
      if (lit < 3) sCoupling -= 4;
      if (!sw) sCoupling -= 3;
      await desktopPage.keyboard.press('Escape');
    } else {
      sCoupling -= 7;
    }
  }

  // 8. Composition & Proportions (8)
  let sComp = 8;
  if (dark.docW > dark.vpW) sComp -= 3;
  if (dark.docH > 1220) sComp -= Math.min(3, (dark.docH - 1220) / 60);
  if (dark.tlBottom > 820) sComp -= Math.min(2, (dark.tlBottom - 820) / 80);

  // 9. Mobile 390px Ergonomics (8)
  let sMobile = 8;
  if (mobilePage) {
    await mobilePage.reload({ waitUntil: 'domcontentloaded' });
    await mobilePage.waitForSelector('.svg-node', { timeout: 4000 });
    const mob = await mobilePage.evaluate(() => {
      const overflow = document.documentElement.scrollWidth - window.innerWidth;
      const railH = document.querySelector('.rail')?.getBoundingClientRect().height || 0;
      const tiny = [...document.querySelectorAll('button')].filter((b) => {
        const r = b.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && r.height < 28 && !b.classList.contains('tl-bar');
      }).length;
      return { overflow, railH, tiny };
    });
    if (mob.overflow > 1) sMobile -= 4;
    if (mob.railH > 60) sMobile -= 2;
    sMobile -= Math.min(2, mob.tiny * 0.4);
  }

  const scores = {
    contrast: +Math.max(0, sContrast).toFixed(2),
    ramp: +Math.max(0, sRamp).toFixed(2),
    spacing: +Math.max(0, sSpacing).toFixed(2),
    diagram: +Math.max(0, sDiagram).toFixed(2),
    timeline: +Math.max(0, sTimeline).toFixed(2),
    typography: +Math.max(0, sType).toFixed(2),
    coupling: +Math.max(0, sCoupling).toFixed(2),
    composition: +Math.max(0, sComp).toFixed(2),
    mobile: +Math.max(0, sMobile).toFixed(2),
  };
  const total = +Object.values(scores).reduce((a, b) => a + b, 0).toFixed(2);
  return { total, scores, meta: { darkLow, lightLow, primAvg: +primAvg.toFixed(1), secAvg: +secAvg.toFixed(1), mutAvg: +mutAvg.toFixed(1), nestedRadiusErr: dark.nestedRadiusErr, docH: dark.docH, tlBottom: Math.round(dark.tlBottom), collisions: dark.collisions, svgErrors: dark.svgErrors, svgSymErr: +dark.svgSymErr.toFixed(1) } };
}

// Structured, real design mutation space (tokens & layout geometry in styles.css)
const MUTATIONS = [
  { name: 'dark-text-1', re: /(--text:\s*)(#[0-9A-Fa-f]{6})(;)/, kind: 'hex', deltas: [-6, -3, 3, 6] },
  { name: 'dark-text-2', re: /(--text-2:\s*)(#[0-9A-Fa-f]{6})(;)/, kind: 'hex', deltas: [-8, -4, 4, 8] },
  { name: 'dark-text-3', re: /(--text-3:\s*)(#[0-9A-Fa-f]{6})(;)/, kind: 'hex', deltas: [-8, -4, 4, 8] },
  { name: 'dark-shell', re: /(--shell:\s*)(#[0-9A-Fa-f]{6})(;)/, kind: 'hex', deltas: [-3, -2, 2, 3] },
  { name: 'dark-bg', re: /(--bg:\s*)(#[0-9A-Fa-f]{6})(;)/, kind: 'hex', deltas: [-3, -2, 2, 3] },
  { name: 'dark-card', re: /(--card:\s*)(#[0-9A-Fa-f]{6})(;)/, kind: 'hex', deltas: [-3, -2, 2, 3] },
  { name: 'dark-surface', re: /(--surface:\s*)(#[0-9A-Fa-f]{6})(;)/, kind: 'hex', deltas: [-3, -2, 2, 3] },
  { name: 'dark-surface-hover', re: /(--surface-hover:\s*)(#[0-9A-Fa-f]{6})(;)/, kind: 'hex', deltas: [-4, -2, 2, 4] },
  { name: 'light-shell', re: /(\[data-theme="light"\][\s\S]*?--shell:\s*)(#[0-9A-Fa-f]{6})(;)/, kind: 'hex', deltas: [-6, -3, 3, 6] },
  { name: 'light-bg', re: /(\[data-theme="light"\][\s\S]*?--bg:\s*)(#[0-9A-Fa-f]{6})(;)/, kind: 'hex', deltas: [-6, -3, 3, 6] },
  { name: 'light-surface', re: /(\[data-theme="light"\][\s\S]*?--surface:\s*)(#[0-9A-Fa-f]{6})(;)/, kind: 'hex', deltas: [-6, -3, 3, 6] },
  { name: 'light-surface-hover', re: /(\[data-theme="light"\][\s\S]*?--surface-hover:\s*)(#[0-9A-Fa-f]{6})(;)/, kind: 'hex', deltas: [-6, -3, 3, 6] },
  { name: 'light-text-2', re: /(\[data-theme="light"\][\s\S]*?--text-2:\s*)(#[0-9A-Fa-f]{6})(;)/, kind: 'hex', deltas: [-6, -3, 3, 6] },
  { name: 'light-text-3', re: /(\[data-theme="light"\][\s\S]*?--text-3:\s*)(#[0-9A-Fa-f]{6})(;)/, kind: 'hex', deltas: [-6, -3, 3, 6] },
  { name: 'radius-md', re: /(--radius-md:\s*)(\d+)(px;)/, kind: 'int', values: [8, 10, 12] },
  { name: 'radius-lg', re: /(--radius-lg:\s*)(\d+)(px;)/, kind: 'int', values: [14, 16, 18, 20] },
  { name: 'body-line-height', re: /(body\s*\{[\s\S]*?line-height:\s*)([\d.]+)(;)/, kind: 'float', values: [1.44, 1.46, 1.48, 1.50] },
  { name: 'hero-title-size', re: /(\.hero-title\s*\{[\s\S]*?font-size:\s*)(\d+)(px;)/, kind: 'int', values: [22, 23, 24, 25] },
  { name: 'panel-height', re: /(\.panel\s*\{[\s\S]*?height:\s*)(\d+)(px;)/, kind: 'int', values: [420, 440, 456, 468, 472] },
  { name: 'diagram-max-h', re: /(\.plate-svg\s*\{[\s\S]*?max-height:\s*)(\d+)(px;)/, kind: 'int', values: [260, 268, 276, 284] },
  { name: 'timeline-h', re: /(\.timeline-track\s*\{[\s\S]*?height:\s*)(\d+)(px;)/, kind: 'int', values: [44, 48, 52, 56] },
];

function applyMutation(css, mut, idx) {
  const m = mut.re.exec(css);
  if (!m) return null;
  const cur = m[2];
  let next;
  if (mut.kind === 'hex') {
    const delta = mut.deltas[idx % mut.deltas.length];
    next = shiftHex(cur, delta);
  } else if (mut.kind === 'int' || mut.kind === 'float') {
    const vals = mut.values.filter((v) => String(v) !== cur);
    if (!vals.length) return null;
    next = String(vals[idx % vals.length]);
  }
  if (!next || next === cur) return null;
  const updated = css.replace(mut.re, `$1${next}$3`);
  return { updated, desc: `${mut.name}: ${cur} -> ${next}` };
}

async function main() {
  const browser = await chromium.launch({ headless: true });
  const desktopPage = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const mobilePage = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await desktopPage.goto(URL, { waitUntil: 'networkidle' });
  await mobilePage.goto(URL, { waitUntil: 'networkidle' });

  let bestCss = fs.readFileSync(CSS_PATH, 'utf8');
  let best = await scoreDashboard(desktopPage, mobilePage, true);
  const startScore = best.total;
  let kept = 0;

  fs.writeFileSync(LOG_PATH, JSON.stringify({ iter: 0, action: 'baseline', kept: true, ...best }) + '\n');
  console.log(`Iter 0 (baseline): ${best.total}/100`, JSON.stringify(best.scores));

  for (let i = 1; i <= ITERATIONS; i++) {
    const mut = MUTATIONS[(i - 1) % MUTATIONS.length];
    const variantIdx = Math.floor((i - 1) / MUTATIONS.length);
    const cand = applyMutation(bestCss, mut, variantIdx);
    if (!cand) {
      fs.appendFileSync(LOG_PATH, JSON.stringify({ iter: i, action: `${mut.name}: skip`, kept: false, total: best.total }) + '\n');
      continue;
    }

    fs.writeFileSync(CSS_PATH, cand.updated);
    const checkMob = i % 10 === 0 || i === ITERATIONS;
    const checkInt = i % 20 === 0 || i === ITERATIONS;
    const res = await scoreDashboard(desktopPage, checkMob ? mobilePage : null, checkInt);

    if (res.total > best.total + 0.005) {
      const delta = +(res.total - best.total).toFixed(2);
      bestCss = cand.updated;
      best = res;
      kept++;
      console.log(`Iter ${i}: KEPT  ${cand.desc}  => ${best.total}/100 (+${delta})`);
      fs.appendFileSync(LOG_PATH, JSON.stringify({ iter: i, action: cand.desc, kept: true, delta, ...res }) + '\n');
    } else {
      fs.writeFileSync(CSS_PATH, bestCss);
      fs.appendFileSync(LOG_PATH, JSON.stringify({ iter: i, action: cand.desc, kept: false, candidateScore: res.total, bestScore: best.total }) + '\n');
    }
  }

  // Final full verification (desktop dark + light + interaction + mobile)
  fs.writeFileSync(CSS_PATH, bestCss);
  const finalRes = await scoreDashboard(desktopPage, mobilePage, true);
  console.log(`\nFINAL after ${ITERATIONS} iterations: ${startScore} -> ${finalRes.total}/100 (${kept} improvements kept)`);
  console.log('Scores:', JSON.stringify(finalRes.scores));
  console.log('Meta:', JSON.stringify(finalRes.meta));

  await browser.close();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
