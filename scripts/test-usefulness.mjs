#!/usr/bin/env node
/**
 * Operator Usefulness Test Suite for the Rufus Dashboard.
 * Tests 10 real diagnostic & action jobs an owner actually opens the dashboard to do,
 * using real headless Chromium against http://127.0.0.1:4747.
 */
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { chromium } = require('~/node_modules/playwright');

const URL = process.env.DASHBOARD_URL || 'http://127.0.0.1:4747';

async function run() {
  const browser = await chromium.launch({ headless: true });
  const results = [];
  const check = (id, name, pass, detail) => {
    results.push({ id, name, pass: !!pass, detail });
  };

  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    await page.goto(URL, { waitUntil: 'networkidle' });
    await page.waitForSelector('.svg-node', { timeout: 5000 });
    await page.waitForSelector('.tl-bar', { timeout: 5000 });

    // Fetch ground-truth snapshot so tests know what real data exists right now
    const snap = await page.evaluate(() => fetch('/api/snapshot').then((r) => r.json()));

    // ------------------------------------------------------------------
    // JOB 1: Catch Speaker Hallucinations (Intent vs Sent Message)
    // ------------------------------------------------------------------
    {
      const sentWake = (snap.wakes || []).find((w) => w.sent > 0);
      if (!sentWake) {
        check('J1', 'Compare send_message intent vs actual sent text', true, 'Skipped (no sent wakes in 24h)');
      } else {
        // Switch to Wake log -> Sent -> click first sent wake
        await page.locator('#rightSwitch button[data-view="wakes"]').click();
        await page.locator('#wakeFilter button[data-wfilter="sent"]').click();
        await page.waitForTimeout(150);
        const firstSentRow = page.locator('#rightBody .row-card').first();
        if ((await firstSentRow.count()) > 0) {
          await firstSentRow.click();
          await page.waitForTimeout(300);
          const sheetText = (await page.locator('#sheet').textContent()) || '';
          const hasIntentLabel = /intent|purpose|asked speaker/i.test(sheetText);
          const hasSentLabel = /actually sent|sent message|sent to you/i.test(sheetText);
          const hasIntentBlock = (await page.locator('#sheet .intent-box, #sheet .turn-input').count()) > 0;
          const hasSentBlock = (await page.locator('#sheet .info-box.sent').count()) > 0;
          // Verify intent isn't truncated at 280 chars if raw wake has longer purpose
          const wakeDetail = await page.evaluate((id) => fetch(`/api/wake/${id}`).then((r) => r.json()), sentWake.wakeId);
          const sendTurn = (wakeDetail.trace || []).find((t) => t.toolId === 'send_message');
          const purposeStr = String(sendTurn?.input?.purpose || sendTurn?.input?.text || '');
          const notHardTruncated = !purposeStr.endsWith('…') || purposeStr.length > 350;
          const pass = hasIntentLabel && hasSentLabel && hasIntentBlock && hasSentBlock && notHardTruncated;
          check('J1', 'Compare send_message intent vs actual sent text', pass,
            pass ? 'Shows full Intent side-by-side with Sent text'
              : `Missing: intentLabel=${hasIntentLabel}, sentLabel=${hasSentLabel}, intentBlock=${hasIntentBlock}, sentBlock=${hasSentBlock}, untruncated=${notHardTruncated} (len=${purposeStr.length})`);
          await page.keyboard.press('Escape');
          await page.waitForTimeout(120);
        } else {
          check('J1', 'Compare send_message intent vs actual sent text', false, 'No sent wake rows rendered');
        }
      }
    }

    // ------------------------------------------------------------------
    // JOB 2: Inspect Exact Tool Inputs & Outputs on Every Turn
    // ------------------------------------------------------------------
    {
      await page.locator('#wakeFilter button[data-wfilter="acted"]').click();
      await page.waitForTimeout(120);
      await page.locator('#rightBody .row-card').first().click();
      await page.waitForTimeout(280);
      const turnCount = await page.locator('#sheet .turn-card').count();
      const inputBlocks = await page.locator('#sheet .turn-input, #sheet .intent-box').count();
      const durationShown = /\d+(?:ms|s)\b/.test((await page.locator('#sheet').textContent()) || '');
      const pass = turnCount > 0 && inputBlocks > 0 && durationShown;
      check('J2', 'Inspect tool inputs, thoughts & receipts per turn', pass,
        pass ? `${turnCount} turns with ${inputBlocks} input blocks & durations`
          : `turns=${turnCount}, inputBlocks=${inputBlocks}, durationShown=${durationShown}`);
      await page.keyboard.press('Escape');
      await page.waitForTimeout(100);
    }

    // ------------------------------------------------------------------
    // JOB 3: Diagnose Why a Wake Crashed / Had Issues
    // ------------------------------------------------------------------
    {
      const hasIssues = (snap.wakes || []).some((w) => w.ending === 'crashed' || w.ending === 'unreadable' || w.ending === 'cap');
      if (!hasIssues) {
        check('J3', 'Diagnose crashed/issue wakes', true, 'No issue wakes in 24h');
      } else {
        await page.locator('#wakeFilter button[data-wfilter="issues"]').click();
        await page.waitForTimeout(120);
        const rowCount = await page.locator('#rightBody .row-card').count();
        await page.locator('#rightBody .row-card').first().click();
        await page.waitForTimeout(260);
        const txt = (await page.locator('#sheet').textContent()) || '';
        const hasErrorOrReason = /error|failed|crashed|turn cap|unreadable|model/i.test(txt);
        const pass = rowCount > 0 && hasErrorOrReason;
        check('J3', 'Diagnose crashed/issue wakes', pass,
          pass ? `${rowCount} issue wakes listed; drawer explains failure` : `rows=${rowCount}, hasReason=${hasErrorOrReason}`);
        await page.keyboard.press('Escape');
        await page.waitForTimeout(100);
      }
    }

    // ------------------------------------------------------------------
    // JOB 4: Cost Audit ("Where did today's spend go?")
    // ------------------------------------------------------------------
    {
      await page.locator('.metric-chip', { hasText: 'Spend' }).click();
      await page.waitForTimeout(150);
      const activeFilter = await page.locator('#wakeFilter button[aria-checked="true"]').getAttribute('data-wfilter');
      const costs = await page.locator('#rightBody .row-card .row-meta').evaluateAll((els) =>
        els.slice(0, 5).map((e) => {
          const m = (e.textContent || '').match(/\$([\d.]+)/);
          return m ? Number(m[1]) : 0;
        })
      );
      const sortedDesc = costs.length >= 2 && costs[0] >= costs[1];
      const pass = activeFilter === 'expensive' && sortedDesc && costs[0] > 0;
      check('J4', 'Cost audit: click Spend -> sorted costliest wakes', pass,
        pass ? `Sorted descending: $${costs.slice(0, 3).join(', $')}` : `filter=${activeFilter}, costs=${JSON.stringify(costs)}`);
    }

    // ------------------------------------------------------------------
    // JOB 5: Diagnose Broken Sense & Failing Tools in 1 Click
    // ------------------------------------------------------------------
    {
      await page.locator('.svg-node[aria-label^="Senses"]').click();
      await page.waitForTimeout(180);
      const sensesTxt = (await page.locator('#sheet').textContent()) || '';
      const broken = (snap.anatomy?.senseHealth || []).find((h) => h.status === 'broken');
      const showsBrokenProblem = !broken || (sensesTxt.toLowerCase().includes(broken.id.toLowerCase()) && (broken.problem ? sensesTxt.includes(broken.problem.slice(0, 18)) : true));
      await page.keyboard.press('Escape');
      await page.waitForTimeout(100);

      await page.locator('.svg-node[aria-label^="Tools"]').click();
      await page.waitForTimeout(180);
      const toolsTxt = (await page.locator('#sheet').textContent()) || '';
      const hasToolRoster = (await page.locator('#sheet .kv-row').count()) >= 6;
      const pass = showsBrokenProblem && hasToolRoster;
      check('J5', 'Diagnose broken sense details & tool roster', pass,
        pass ? 'Shows exact broken connector problem + tool roster'
          : `showsBrokenProblem=${showsBrokenProblem}, toolRows=${await page.locator('#sheet .kv-row').count()}`);
      await page.keyboard.press('Escape');
      await page.waitForTimeout(100);
    }

    // ------------------------------------------------------------------
    // JOB 6: Review Pending Approval Diff / Command Cleanly
    // ------------------------------------------------------------------
    {
      const hasApprovals = (snap.approvals || []).length > 0;
      if (!hasApprovals) {
        check('J6', 'Review pending approval diff cleanly', true, 'No pending approvals');
      } else {
        await page.locator('#needsFilter button[data-nfilter="approvals"]').click();
        await page.waitForTimeout(120);
        await page.locator('#needsList .row-card').first().click();
        await page.waitForTimeout(180);
        const hasFormattedDiffOrCmd = (await page.locator('#sheet .diff-view, #sheet .cmd-box').count()) > 0;
        const pass = hasFormattedDiffOrCmd;
        check('J6', 'Review pending approval diff cleanly', pass,
          pass ? 'Renders clean formatted diff/command view (not raw JSON dump)'
            : 'Shows raw JSON blob instead of clean diff/command view');
        await page.keyboard.press('Escape');
        await page.waitForTimeout(100);
      }
    }

    // ------------------------------------------------------------------
    // JOB 7: Inspect Actual Recent Bouncer Decisions (Why Woke vs Ignored)
    // ------------------------------------------------------------------
    {
      await page.locator('.svg-node[aria-label^="Bouncer"]').click();
      await page.waitForTimeout(180);
      const decisionRows = await page.locator('#sheet .decision-row').count();
      const pass = decisionRows >= 3;
      check('J7', 'Inspect recent Bouncer WAKE/SLEEP decisions & reasons', pass,
        pass ? `Shows ${decisionRows} recent Bouncer decisions with backend & event`
          : `Only summary counts shown (0 decision rows)`);
      await page.keyboard.press('Escape');
      await page.waitForTimeout(100);
    }

    // ------------------------------------------------------------------
    // JOB 8: Inspect Actual Upcoming Scheduled Watches / Timers
    // ------------------------------------------------------------------
    {
      await page.locator('.svg-node[aria-label^="Sleep"]').click();
      await page.waitForTimeout(180);
      const watchRows = await page.locator('#sheet .watch-row').count();
      const expected = (snap.anatomy?.sleep?.timers || 0) > 0;
      const pass = !expected || watchRows >= 2;
      check('J8', 'Inspect upcoming scheduled checks & fire times', pass,
        pass ? `Lists ${watchRows} upcoming scheduled checks`
          : `Only shows count (${snap.anatomy?.sleep?.timers} timers), not the actual schedule list`);
      await page.keyboard.press('Escape');
      await page.waitForTimeout(100);
    }

    // ------------------------------------------------------------------
    // JOB 9: Trace Goal Target, Reality, Next Check & Linked Wakes
    // ------------------------------------------------------------------
    {
      await page.locator('#rightSwitch button[data-view="goals"]').click();
      await page.locator('#gapFilter button[data-gfilter="open"]').click();
      await page.waitForTimeout(120);
      await page.locator('#rightBody .row-card').first().click();
      await page.waitForTimeout(180);
      const txt = (await page.locator('#sheet').textContent()) || '';
      const hasTarget = /target/i.test(txt);
      const hasReality = /current state|reality/i.test(txt);
      const hasNext = /next scheduled|scheduled/i.test(txt);
      const hasWakeLink = (await page.locator('#sheet .wake-link').count()) > 0;
      const pass = hasTarget && hasReality && (hasNext || hasWakeLink);
      check('J9', 'Inspect goal target, reality, next check & linked wakes', pass,
        pass ? 'Shows target, reality, next check & clickable wake links'
          : `target=${hasTarget}, reality=${hasReality}, next=${hasNext}, wakeLinks=${await page.locator('#sheet .wake-link').count()}`);
      await page.keyboard.press('Escape');
      await page.waitForTimeout(100);
    }

    // ------------------------------------------------------------------
    // JOB 10: Visual Timeline-to-Model Trace + Keyboard Stepping
    // ------------------------------------------------------------------
    {
      await page.locator('.tl-bar').last().click();
      await page.waitForTimeout(150);
      const lit = await page.locator('.svg-node.lit, .svg-node.lit-mint, .svg-node.lit-coral, .svg-node.lit-sky').count();
      const stripVis = await page.locator('#selectedWake').isVisible();
      const before = await page.locator('.tl-bar.selected').getAttribute('aria-label');
      await page.keyboard.press('ArrowLeft');
      await page.waitForTimeout(120);
      const after = await page.locator('.tl-bar.selected').getAttribute('aria-label');
      const pass = lit >= 3 && stripVis && before !== after;
      check('J10', 'Timeline click traces path on diagram + keyboard step', pass,
        pass ? `Lit ${lit} stages, showed wake strip, ArrowLeft stepped cleanly`
          : `lit=${lit}, stripVis=${stripVis}, stepped=${before !== after}`);
    }

    await page.close();
  } finally {
    await browser.close();
  }

  const passed = results.filter((r) => r.pass).length;
  const score = Math.round((passed / results.length) * 100);
  console.log(JSON.stringify({ score, passed, total: results.length, results }, null, 2));
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
