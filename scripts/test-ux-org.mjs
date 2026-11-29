#!/usr/bin/env node
/**
 * UX & Information Architecture Analyzer for the Rufus Dashboard.
 * Measures organization, cognitive load, scroll traps, click depth,
 * duplicate controls, hit-target ergonomics, and reading comfort in real Chromium.
 */
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { chromium } = require('~/node_modules/playwright');

const URL = process.env.DASHBOARD_URL || 'http://127.0.0.1:4747';

async function run() {
  const browser = await chromium.launch({ headless: true });
  const deductions = [];
  const scores = {
    cognitiveLoad: 15,
    scrollTraps: 15,
    clickDepth: 15,
    singleSource: 15,
    readingComfort: 12,
    hitTargets: 10,
    visualQuietness: 10,
    contextClarity: 8,
  };
  const deduct = (cat, pts, reason) => {
    const actual = Math.min(scores[cat], pts);
    scores[cat] = Math.max(0, +(scores[cat] - actual).toFixed(2));
    if (actual > 0) deductions.push({ cat, pts: +actual.toFixed(2), reason });
  };

  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
    await page.goto(URL, { waitUntil: 'networkidle' });
    await page.waitForSelector('.svg-node, .app-shell', { timeout: 5000 });
    await page.waitForTimeout(200);

    const metrics = await page.evaluate(() => {
      const vis = (el) => {
        const r = el.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) return false;
        const st = getComputedStyle(el);
        return st.visibility !== 'hidden' && st.display !== 'none' && Number(st.opacity) > 0.05;
      };

      // 1. Simultaneously visible segmented filter/tab bars
      const visibleSegs = [...document.querySelectorAll('.seg, [role="radiogroup"], [role="tablist"]')].filter(vis);

      // 2. Scroll-inside-scroll traps: scrollable sub-containers inside a scrollable page
      const docScrollable = document.documentElement.scrollHeight > window.innerHeight + 20;
      const innerScrolls = [...document.querySelectorAll('*')].filter((el) => {
        if (el === document.documentElement || el === document.body) return false;
        if (!vis(el)) return false;
        const st = getComputedStyle(el);
        const oy = st.overflowY;
        const isScrollable = (oy === 'auto' || oy === 'scroll') && el.scrollHeight > el.clientHeight + 20;
        if (!isScrollable) return false;
        // Full-height app-shell panes (taking >= 75% of viewport height with non-scrolling body) are NOT scroll traps
        const r = el.getBoundingClientRect();
        const isAppPane = !docScrollable && r.height >= window.innerHeight * 0.72;
        return !isAppPane;
      }).map((el) => ({ cls: el.className || el.id, h: Math.round(el.getBoundingClientRect().height) }));

      // 3. Duplicate wake filter controls & repeated "need you" counters
      const wakeFilterBars = visibleSegs.filter((s) => /acted|sent|issues/i.test(s.textContent || '')).length;
      const needsCounters = [...document.querySelectorAll('button, .metric-chip, .count-badge, .nav-badge')].filter((el) => {
        if (!vis(el)) return false;
        const txt = (el.textContent || '').trim();
        return /\bneed/i.test(txt) || el.id === 'needsCount' || el.id === 'needsChip';
      }).length;

      // 4. Timeline bar hit-target width
      const tlBars = [...document.querySelectorAll('.tl-bar')].filter(vis);
      const minBarW = tlBars.length ? Math.min(...tlBars.map((b) => b.getBoundingClientRect().width)) : 0;

      // 5. Visual quietness: count distinct bordered card/panel/chip containers visible at once
      const borderedContainers = [...document.querySelectorAll('.metric-chip, .model-card, .panel, .card, .nav-group')].filter(vis).length;

      // 6. Does the layout have clear primary navigation (sidebar or top nav)?
      const hasPrimaryNav = !!document.querySelector('nav[aria-label], .sidebar');

      return {
        visibleSegCount: visibleSegs.length,
        docScrollable,
        innerScrolls,
        wakeFilterBars,
        needsCounters,
        tlBarCount: tlBars.length,
        minBarW: +minBarW.toFixed(1),
        borderedContainers,
        hasPrimaryNav,
      };
    });

    // Score 1: Cognitive load (15)
    if (metrics.visibleSegCount > 2) {
      deduct('cognitiveLoad', Math.min(12, (metrics.visibleSegCount - 2) * 3.5), `${metrics.visibleSegCount} competing filter/tab bars visible simultaneously (target <= 2)`);
    }

    // Score 2: Scroll traps (15)
    if (metrics.innerScrolls.length > 0) {
      deduct('scrollTraps', Math.min(15, metrics.innerScrolls.length * 7.5), `${metrics.innerScrolls.length} cramped scroll-inside-scroll traps (${metrics.innerScrolls.map((x) => `${x.cls}:${x.h}px`).join(', ')})`);
    }

    // Score 3: Single source of truth (15)
    if (metrics.wakeFilterBars > 1) {
      deduct('singleSource', 7, `${metrics.wakeFilterBars} separate unsynchronized wake filter bars on screen`);
    }
    if (metrics.needsCounters > 2) {
      deduct('singleSource', 5, `"Needs you" count repeated in ${metrics.needsCounters} places simultaneously`);
    }

    // Score 4: Timeline hit targets (10)
    if (metrics.tlBarCount > 0 && metrics.minBarW < 12) {
      deduct('hitTargets', Math.min(10, (12 - metrics.minBarW) * 1.5), `Timeline bars are only ${metrics.minBarW}px wide — fiddly to click (target >= 12px hit area)`);
    }

    // Score 5: Visual quietness (10)
    if (metrics.borderedContainers > 6) {
      deduct('visualQuietness', Math.min(8, (metrics.borderedContainers - 6) * 2), `${metrics.borderedContainers} competing bordered containers visible at once (target <= 6)`);
    }

    // Score 6: Context clarity & navigation (8)
    if (!metrics.hasPrimaryNav) {
      deduct('contextClarity', 5, 'No clear primary navigation (relies on hidden metric-chip clicks & scrolling)');
    }

    // Score 7 & 8: Click depth + Reading comfort for inspecting a sent wake (Intent vs Sent)
    let clicksToIntent = 0;
    let readerWidth = 0;
    let overlaysDiagram = false;

    // Try navigating to a sent wake cleanly
    const navWakes = page.locator('.sidebar button[data-nav="wakes"]');
    if ((await navWakes.count()) > 0) {
      await navWakes.first().click(); clicksToIntent++;
      await page.waitForTimeout(250);
      // Already defaults to Sent & auto-selects first wake!
      const reader = page.locator('#wakesDetail');
      if (await reader.isVisible()) {
        readerWidth = Math.round((await reader.boundingBox())?.width || 0);
        overlaysDiagram = (await reader.evaluate((el) => getComputedStyle(el).position === 'fixed'));
      }
    } else {
      // Legacy flat layout path: click Wake log tab -> Sent -> first row
      const wlTab = page.locator('#rightSwitch button[data-view="wakes"]');
      if ((await wlTab.count()) > 0) {
        await wlTab.click(); clicksToIntent++;
        await page.locator('#wakeFilter button[data-wfilter="sent"]').click(); clicksToIntent++;
        await page.waitForTimeout(120);
        await page.locator('#rightBody .row-card').first().click(); clicksToIntent++;
        await page.waitForTimeout(250);
        const sheet = page.locator('#sheet');
        if (await sheet.isVisible()) {
          readerWidth = Math.round((await sheet.boundingBox())?.width || 0);
          overlaysDiagram = true;
        }
      }
    }

    if (clicksToIntent > 2) {
      deduct('clickDepth', Math.min(8, (clicksToIntent - 2) * 4), `Takes ${clicksToIntent} clicks to read a sent wake's Intent vs Sent (target <= 2)`);
    }
    if (readerWidth < 560) {
      deduct('readingComfort', 6, `Wake reader is only ${readerWidth}px wide — cramped for reading multi-turn traces (target >= 560px)`);
    }
    if (overlaysDiagram) {
      deduct('readingComfort', 4, 'Wake reader is a floating overlay that covers the workspace instead of a dedicated calm reading pane');
    }

    await page.close();
  } finally {
    await browser.close();
  }

  const total = +Object.values(scores).reduce((a, b) => a + b, 0).toFixed(2);
  console.log(JSON.stringify({ total, scores, deductions }, null, 2));
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
