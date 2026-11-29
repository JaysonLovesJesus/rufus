#!/usr/bin/env node
/**
 * Strict, Accurate Design Quality Measurer for the Rufus Dashboard.
 * Measures 10 objective dimensions (100 points total) in real headless Chromium
 * across desktop dark, desktop light, interactive wake-scrubbing, drawer, and mobile 390px.
 */
import { createRequire } from 'node:module';
import fs from 'node:fs';

const require = createRequire(import.meta.url);
const { chromium } = require('~/node_modules/playwright');

const URL = process.env.DASHBOARD_URL || 'http://127.0.0.1:4747';
const SCREENSHOT_OUT = process.env.SCREENSHOT_OUT || '';
const LOG_FILE = process.env.LOG_FILE || '';
const ITER_LABEL = process.env.ITER_LABEL || '';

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
function contrastRatio(c1, c2) {
  const l1 = relLum(c1);
  const l2 = relLum(c2);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}
function saturation({ r, g, b }) {
  const max = Math.max(r, g, b) / 255;
  const min = Math.min(r, g, b) / 255;
  return max === 0 ? 0 : (max - min) / max;
}

async function auditTheme(page) {
  return await page.evaluate(() => {
    const parseRgbStr = (str) => {
      if (!str || str === 'transparent' || str === 'none') return null;
      const m = str.match(/rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,\s/]+([\d.]+))?\s*\)/);
      if (!m) return null;
      return { r: +m[1], g: +m[2], b: +m[3], a: m[4] === undefined ? 1 : +m[4] };
    };
    const effectiveBg = (el) => {
      const layers = [];
      let cur = el;
      while (cur && cur.nodeType === 1) {
        const bg = parseRgbStr(getComputedStyle(cur).backgroundColor);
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
    const isVisible = (el) => {
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) return false;
      const st = getComputedStyle(el);
      return st.visibility !== 'hidden' && st.display !== 'none' && Number(st.opacity) > 0.05;
    };

    const textSamples = [];
    const badWeights = [];
    const badTracking = [];
    const rawLeaks = [];
    const jargonLeaks = [];
    const rawRe = /\b(?:gap_[a-z0-9]{6}|watch_[0-9a-f]{6}|job_[0-9a-f]{6}|wake_[0-9a-f]{8}|\/Users\/[a-zA-Z0-9._-]+\/|[a-z]+\.(?:recent|today|reply|tidy|send|read_chat|write|list|search|status|upgrade|run|thread|inspect))\b/;
    const jargonRe = /\b(?:SetFit|Bouncer slept|Clean sleep|Median turns|Self-opt gaps|Other down|Root look for gaps)\b/;

    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      const txt = node.textContent.trim();
      if (!txt) continue;
      const el = node.parentElement;
      if (!el || !isVisible(el) || el.closest('svg')) continue;
      const st = getComputedStyle(el);
      const fg = parseRgbStr(st.color);
      const bg = effectiveBg(el);
      const fs = parseFloat(st.fontSize);
      const fw = parseInt(st.fontWeight, 10) || 400;
      const ls = parseFloat(st.letterSpacing) || 0;
      if (fg && bg) textSamples.push({ text: txt.slice(0, 40), fg, bg, fs, cls: el.className || el.tagName });
      if (fw >= 700) badWeights.push({ text: txt.slice(0, 30), fw });
      if (fs < 15 && ls < -0.15) badTracking.push({ text: txt.slice(0, 30), fs, ls });
      if (rawRe.test(txt)) rawLeaks.push(txt.slice(0, 70));
      if (jargonRe.test(txt)) jargonLeaks.push(txt.slice(0, 70));
    }

    // 4px spacing grid audit (strict: every padding/gap on structural elements must be a multiple of 4)
    const offGrid = [];
    const gridTargets = document.querySelectorAll('.rail-inner, .page, .hero, .metric-chip, .model-card, .card-bar, .timeline-dock, .panel, .panel-head, .panel-subbar, .panel-body, .row-card');
    for (const el of gridTargets) {
      if (!isVisible(el)) continue;
      const st = getComputedStyle(el);
      for (const prop of ['paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft', 'gap']) {
        const v = parseFloat(st[prop]);
        if (Number.isFinite(v) && v > 0 && v % 4 !== 0) {
          offGrid.push(`${el.className || el.tagName}.${prop}=${v}`);
        }
      }
    }

    // SVG diagram precision + directional markers
    const svgIssues = [];
    const svgTextSamples = [];
    const svg = document.querySelector('#plateSvg');
    let hasArrowMarkers = false;
    if (svg) {
      hasArrowMarkers = svg.querySelectorAll('marker').length > 0;
      const nodes = [...svg.querySelectorAll('.svg-node')];
      for (const g of nodes) {
        const box = g.querySelector('.n-box');
        if (!box) continue;
        const br = box.getBoundingClientRect();
        const boxFill = parseRgbStr(getComputedStyle(box).fill);
        const texts = [...g.querySelectorAll('text')];
        const textRects = [];
        for (const t of texts) {
          const tr = t.getBoundingClientRect();
          const txt = t.textContent.trim();
          const fill = parseRgbStr(getComputedStyle(t).fill);
          const fs = parseFloat(getComputedStyle(t).fontSize);
          if (fill && boxFill) svgTextSamples.push({ text: txt.slice(0, 30), fg: fill, bg: boxFill, fs });
          if (txt.endsWith('…')) svgIssues.push(`truncated: "${txt}"`);
          if (tr.right > br.right - 6) svgIssues.push(`overflow-right: "${txt}"`);
          if (tr.bottom > br.bottom - 4) svgIssues.push(`overflow-bottom: "${txt}"`);
          if (tr.left < br.left + 6) svgIssues.push(`overflow-left: "${txt}"`);
          for (const prev of textRects) {
            const ox = Math.min(tr.right, prev.r.right) - Math.max(tr.left, prev.r.left);
            const oy = Math.min(tr.bottom, prev.r.bottom) - Math.max(tr.top, prev.r.top);
            if (ox > 2 && oy > 1) svgIssues.push(`overlap: "${prev.t}" & "${txt}"`);
          }
          textRects.push({ t: txt, r: tr });
        }
      }
    }

    // Timeline bar collisions (exact pixel overlap check)
    const bars = [...document.querySelectorAll('.tl-bar')].map((b) => b.getBoundingClientRect()).sort((a, b) => a.left - b.left);
    let barCollisions = 0;
    for (let i = 1; i < bars.length; i++) {
      if (bars[i].left < bars[i - 1].right - 1) barCollisions++;
    }

    // Boxiness check: how many row-cards have heavy distinct card backgrounds inside already-bordered panels
    const panelBg = parseRgbStr(getComputedStyle(document.querySelector('.panel') || document.body).backgroundColor);
    let boxyRows = 0;
    for (const r of document.querySelectorAll('.row-card')) {
      if (!isVisible(r)) continue;
      const rbg = parseRgbStr(getComputedStyle(r).backgroundColor);
      if (rbg && panelBg && rbg.a > 0.5 && Math.abs(rbg.r - panelBg.r) > 4) boxyRows++;
    }

    const heroFs = parseFloat(getComputedStyle(document.querySelector('.hero-title') || document.body).fontSize) || 14;
    const bodyFs = parseFloat(getComputedStyle(document.body).fontSize) || 14;
    const docH = document.documentElement.scrollHeight;
    const docW = document.documentElement.scrollWidth;
    const vpW = window.innerWidth;
    const p1 = document.querySelector('#needsSec')?.getBoundingClientRect();
    const p2 = document.querySelector('#rightPanel')?.getBoundingClientRect();
    const panelBottomDiff = p1 && p2 ? Math.abs(p1.bottom - p2.bottom) : 0;
    const tlRect = document.querySelector('#timelineTrack')?.getBoundingClientRect();
    const tallRows = [...document.querySelectorAll('.row-card')].map((r) => Math.round(r.getBoundingClientRect().height)).filter((h) => h > 88);

    const surfaceColors = [];
    for (const sel of ['body', '.rail', '.model-card', '.panel']) {
      const el = document.querySelector(sel);
      if (!el) continue;
      const st = getComputedStyle(el);
      const bg = parseRgbStr(st.backgroundColor);
      if (bg) surfaceColors.push({ sel, bg, bgImg: st.backgroundImage, shadow: st.boxShadow });
    }

    return {
      textSamples, svgTextSamples, badWeights, badTracking, rawLeaks, jargonLeaks,
      offGrid, svgIssues, hasArrowMarkers, barCollisions, barCount: bars.length,
      boxyRows, heroRatio: heroFs / bodyFs, docH, docW, vpW, panelBottomDiff,
      tlBottom: tlRect?.bottom ?? 0, tallRows, surfaceColors,
    };
  });
}

async function run() {
  const browser = await chromium.launch({ headless: true });
  const deductions = [];
  const scores = {
    contrast: 12,
    spacing: 10,
    diagram: 12,
    composition: 10,
    typography: 10,
    aesthetic: 10,
    coupling: 10,
    density: 10,
    mobile: 8,
    lightTheme: 8,
  };
  const deduct = (cat, pts, reason) => {
    const actual = Math.min(scores[cat], pts);
    scores[cat] = Math.max(0, +(scores[cat] - actual).toFixed(2));
    if (actual > 0) deductions.push({ cat, pts: +actual.toFixed(2), reason });
  };

  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    const consoleErrors = [];
    page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });
    await page.goto(URL, { waitUntil: 'networkidle' });
    await page.waitForSelector('.svg-node', { timeout: 5000 });
    await page.waitForTimeout(200);
    if (SCREENSHOT_OUT) await page.screenshot({ path: SCREENSHOT_OUT, fullPage: true });

    const dark = await auditTheme(page);

    // 1. Contrast & Legibility (12)
    let lowContrast = 0, tinyFont = 0;
    for (const s of [...dark.textSamples, ...dark.svgTextSamples]) {
      const cr = contrastRatio(blend(s.fg, s.bg), s.bg);
      if (cr < (s.fs >= 14 ? 4.5 : 3.4)) lowContrast++;
      if (s.fs < 10.5) tinyFont++;
    }
    if (lowContrast > 0) deduct('contrast', Math.min(8, lowContrast * 0.5), `${lowContrast} dark text elements below WCAG contrast floor`);
    if (tinyFont > 0) deduct('contrast', Math.min(4, tinyFont * 0.5), `${tinyFont} text elements < 10.5px`);

    // 2. 4px Grid & Alignment (10)
    if (dark.offGrid.length > 0) {
      deduct('spacing', Math.min(7, dark.offGrid.length * 0.25), `${dark.offGrid.length} non-4px spacing values (${dark.offGrid.slice(0, 3).join(', ')})`);
    }
    if (dark.panelBottomDiff > 2) deduct('spacing', 2, `Workspace columns bottom misaligned by ${Math.round(dark.panelBottomDiff)}px`);

    // 3. Diagram Craft & Precision (12)
    if (!dark.hasArrowMarkers) deduct('diagram', 2.5, 'Diagram flow edges lack directional arrow markers');
    if (dark.svgIssues.length > 0) deduct('diagram', Math.min(8, dark.svgIssues.length * 1.5), `SVG issues: ${dark.svgIssues.slice(0, 4).join('; ')}`);

    // 4. Composition & Timeline Readability (10)
    if (dark.docW > dark.vpW) deduct('composition', 3, `Horizontal overflow: ${dark.docW} > ${dark.vpW}`);
    if (dark.docH > 1280) deduct('composition', Math.min(3, (dark.docH - 1280) / 80), `Page height ${dark.docH}px > 1280px`);
    if (dark.tlBottom > 900) deduct('composition', 2, `Timeline below 900px fold (${Math.round(dark.tlBottom)}px)`);
    if (dark.barCount === 0) deduct('composition', 4, 'Timeline has 0 wake bars');
    if (dark.barCollisions > 2) deduct('composition', Math.min(3.5, dark.barCollisions * 0.15), `${dark.barCollisions} colliding/overlapping timeline bars`);

    // 5. Typography & Human Copy Hygiene (10)
    if (dark.heroRatio < 1.55) deduct('typography', 1.5, `Hero/body scale ratio ${dark.heroRatio.toFixed(2)} < 1.55`);
    if (dark.badWeights.length > 0) deduct('typography', Math.min(2, dark.badWeights.length * 0.5), `${dark.badWeights.length} heavy >=700 weights`);
    if (dark.badTracking.length > 0) deduct('typography', Math.min(2, dark.badTracking.length * 0.4), `${dark.badTracking.length} negative tracking on small text`);
    if (dark.rawLeaks.length > 0) deduct('typography', Math.min(4, dark.rawLeaks.length * 1.2), `Raw tool/ID leaks: ${dark.rawLeaks.slice(0, 3).join(' | ')}`);
    if (dark.jargonLeaks.length > 0) deduct('typography', Math.min(3, dark.jargonLeaks.length * 1.2), `Jargon leaks: ${dark.jargonLeaks.slice(0, 3).join(' | ')}`);

    // 6. Grok Bot Aesthetic & Visual Restraint (10)
    for (const sc of dark.surfaceColors) {
      if (saturation(sc.bg) > 0.14) deduct('aesthetic', 2, `Tinted surface ${sc.sel}`);
      if (sc.bgImg && sc.bgImg !== 'none' && sc.bgImg.includes('gradient')) deduct('aesthetic', 1.5, `Gradient on ${sc.sel}`);
    }
    if (dark.boxyRows > 0) deduct('aesthetic', 3, `Box-in-a-box clutter: ${dark.boxyRows} heavy card rows inside already-bordered panels`);

    // 7. Timeline-to-Model Coupling & Interactions (10)
    const firstBar = page.locator('.tl-bar').last();
    if ((await firstBar.count()) > 0) {
      const svgWBefore = (await page.locator('#plateSvg').boundingBox())?.width || 0;
      await firstBar.click();
      await page.waitForTimeout(180);
      const litNodes = await page.locator('.svg-node.lit, .svg-node.lit-mint, .svg-node.lit-coral, .svg-node.lit-sky').count();
      const swVisible = await page.locator('#selectedWake').isVisible();
      if (litNodes < 3) deduct('coupling', 3, `Timeline click only lit ${litNodes} nodes`);
      if (!swVisible) deduct('coupling', 2, 'Timeline click did not show Selected Wake strip');

      // Test ArrowLeft scrubbing
      const selBefore = await page.locator('.tl-bar.selected').getAttribute('aria-label');
      await page.keyboard.press('ArrowLeft');
      await page.waitForTimeout(120);
      const selAfter = await page.locator('.tl-bar.selected').getAttribute('aria-label');
      if (selBefore === selAfter && dark.barCount > 1) deduct('coupling', 1.5, 'ArrowLeft did not step to previous wake');

      const readBtn = page.locator('#selectedWake button', { hasText: 'Read full wake' });
      if ((await readBtn.count()) > 0) {
        await readBtn.click();
        await page.waitForTimeout(220);
        const sheetVisible = await page.locator('#sheet').isVisible();
        const svgWAfter = (await page.locator('#plateSvg').boundingBox())?.width || 0;
        if (!sheetVisible) deduct('coupling', 2, 'Read full wake did not open drawer');
        if (Math.abs(svgWAfter - svgWBefore) > 5) deduct('coupling', 2, 'Drawer crushed diagram width');
        await page.keyboard.press('Escape');
        await page.waitForTimeout(100);
      }
      await page.keyboard.press('Escape');
      await page.waitForTimeout(100);
    } else {
      deduct('coupling', 6, 'No clickable timeline bars');
    }

    // 8. Density & Scannability (10)
    if (dark.tallRows.length > 0) deduct('density', Math.min(4, dark.tallRows.length * 1.2), `${dark.tallRows.length} rows > 88px tall`);
    if (consoleErrors.length > 0) deduct('density', 3, `Console errors: ${consoleErrors.join('; ')}`);

    // 10. Light Theme Fidelity (8)
    await page.locator('#themeBtn').click();
    await page.waitForTimeout(150);
    const light = await auditTheme(page);
    let lightLow = 0;
    for (const s of [...light.textSamples, ...light.svgTextSamples]) {
      if (contrastRatio(blend(s.fg, s.bg), s.bg) < (s.fs >= 14 ? 4.5 : 3.4)) lightLow++;
    }
    if (lightLow > 0) deduct('lightTheme', Math.min(6, lightLow * 0.4), `${lightLow} low-contrast elements in light theme`);
    await page.locator('#themeBtn').click();
    await page.waitForTimeout(100);

    // 9. Mobile 390x844 (8)
    const mPage = await browser.newPage({ viewport: { width: 390, height: 844 } });
    await mPage.goto(URL, { waitUntil: 'networkidle' });
    await mPage.waitForSelector('.svg-node', { timeout: 5000 });
    await mPage.waitForTimeout(150);
    const mob = await mPage.evaluate(() => {
      const overflow = document.documentElement.scrollWidth - window.innerWidth;
      const railH = document.querySelector('.rail')?.getBoundingClientRect().height || 0;
      const smallBtns = [...document.querySelectorAll('button')].filter((b) => {
        const r = b.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && r.height < 28 && !b.classList.contains('tl-bar');
      }).length;
      return { overflow, railH, smallBtns };
    });
    if (mob.overflow > 1) deduct('mobile', 4, `Mobile horizontal overflow by ${mob.overflow}px`);
    if (mob.railH > 64) deduct('mobile', 2, `Mobile header wrapped (${Math.round(mob.railH)}px)`);
    if (mob.smallBtns > 0) deduct('mobile', Math.min(3, mob.smallBtns * 0.4), `${mob.smallBtns} touch targets < 28px on mobile`);
    await mPage.close();
    await page.close();
  } finally {
    await browser.close();
  }

  const total = +Object.values(scores).reduce((a, b) => a + b, 0).toFixed(2);
  const report = { at: new Date().toISOString(), label: ITER_LABEL || undefined, total, scores, deductions };
  if (LOG_FILE) {
    fs.appendFileSync(LOG_FILE, JSON.stringify(report) + '\n');
  }
  console.log(JSON.stringify(report, null, 2));
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
