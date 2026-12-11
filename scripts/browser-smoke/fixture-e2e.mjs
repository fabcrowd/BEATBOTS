#!/usr/bin/env node
/**
 * FIX-2: Extension content scripts initialize on offline fixture pages served at
 * retailer hostnames (local HTTP + Chrome host-resolver-rules).
 * FIX-3: Per-route journey invariant assertions (sacred lock, manual review).
 *
 * Run: node scripts/browser-smoke/fixture-e2e.mjs
 */
import assert from 'node:assert/strict';
import { launchWithExtension, rmProfileDir } from './launch-util.mjs';
import {
  FIXTURE_E2E_ROUTES,
  hostResolverRules,
  startFixtureServer,
} from './fixture-server.mjs';

let browser;
let userDataDir;
let fixtureServer;
/** Set in main() — used to recover popup extension context if chrome.runtime is lost mid-run. */
let extensionContext = { extensionId: null, timeout: 60000 };

/** Poll-recovery rearm: arm → NAV_FAILED clears lock → re-arm. Wait past notifyTargetTabsMonitorChanged re-ping (4200ms) + fixture ATC fail-safe. */
const POLL_RECOVERY_ARM_WAIT_MS = 5500;
const POLL_RECOVERY_STATUS_CYCLES = 56;
const POLL_RECOVERY_STATUS_INTERVAL_MS = 250;

function normalizeProductUrl(url) {
  try {
    const u = new URL(url);
    return u.origin + u.pathname.replace(/\/$/, '');
  } catch {
    return url;
  }
}

/** Mirrors background.js poll loop skip checks (inQueueUrls before navigationLock). */
function pollWouldSkipNavigation(normUrl, inQueueUrls, navigationLock) {
  if (inQueueUrls.has(normUrl)) return true;
  if (navigationLock.has(normUrl)) return true;
  return false;
}

/** Mirrors background.js isInCheckoutFlow — poll must not navigate tabs already in checkout. */
function isInCheckoutFlow(url) {
  if (!url) return false;
  try {
    const path = new URL(url).pathname;
    return /^\/(cart|checkout|thankyou|thank-you|order-confirm)/i.test(path);
  } catch {
    return false;
  }
}

async function ensurePopupExtensionContext(popup) {
  const hasChrome = await popup.evaluate(
    () => typeof chrome !== 'undefined' && typeof chrome.runtime?.sendMessage === 'function'
  );
  if (hasChrome) return;
  if (!extensionContext.extensionId) {
    throw new Error('popup lost extension context and extensionId is unavailable for recovery');
  }
  await popup.goto(`chrome-extension://${extensionContext.extensionId}/popup.html`, {
    waitUntil: 'domcontentloaded',
    timeout: extensionContext.timeout,
  });
  await popup.waitForSelector('#enableToggle', { timeout: 15000 });
  const recovered = await popup.evaluate(
    () => typeof chrome !== 'undefined' && typeof chrome.runtime?.sendMessage === 'function'
  );
  if (!recovered) {
    throw new Error('failed to recover popup extension context after re-navigation');
  }
}

async function sendBg(page, msg) {
  await ensurePopupExtensionContext(page);
  return page.evaluate(
    (m) =>
      new Promise((resolve, reject) => {
        try {
          chrome.runtime.sendMessage(m, (res) => {
            const err = chrome.runtime.lastError;
            if (err) reject(new Error(err.message));
            else resolve(res);
          });
        } catch (e) {
          reject(e);
        }
      }),
    msg
  );
}

/** Fire-and-forget bg message (e.g. ATC_SUCCESS from popup — async handler, no tab id). */
async function sendBgFireAndForget(page, msg) {
  await page.evaluate((m) => {
    try {
      chrome.runtime.sendMessage(m);
    } catch (_) {}
  }, msg);
  await new Promise((r) => setTimeout(r, 150));
}

/** START_MONITOR opens inactive tabs — foreground so fixture ATC fail-safe timers are not background-throttled. */
async function focusMonitorProductTab(page, monitorUrl) {
  let pathNeedle;
  try {
    pathNeedle = new URL(monitorUrl).pathname;
  } catch {
    return;
  }
  const pages = await page.browser().pages();
  for (const p of pages) {
    try {
      if (p.url().includes(pathNeedle)) {
        await p.bringToFront();
        return;
      }
    } catch {
      /* tab closed */
    }
  }
}

async function setStorage(popup, data) {
  await ensurePopupExtensionContext(popup);
  await popup.evaluate(
    (d) =>
      new Promise((resolve, reject) => {
        try {
          chrome.storage.local.set(d, () => {
            const err = chrome.runtime.lastError;
            if (err) reject(new Error(err.message));
            else resolve();
          });
        } catch (e) {
          reject(e);
        }
      }),
    data
  );
}

async function resetQueueState(popup) {
  await sendBg(popup, { type: 'STOP_MONITOR' }).catch(() => {});
  await setStorage(popup, {
    monitor: { active: false, products: [], tabIds: [], counts: {} },
  });
}

const FIXTURE_STORAGE_BASE = {
  enabled: true,
  walmartUseSavedSession: true,
  checkoutSound: false,
  autoPlaceOrder: false,
  shipping: {
    firstName: 'Fixture',
    lastName: 'Test',
    address1: '1 Test St',
    city: 'City',
    state: 'CA',
    zip: '90210',
    phone: '5555555555',
  },
  payment: {
    cardNumber: '4111111111111111',
    expMonth: '12',
    expYear: '30',
    cvv: '123',
  },
};

async function applyRouteStorage(popup, route, port) {
  await resetQueueState(popup);

  if (!route.invariants?.length) {
    await setStorage(popup, { enabled: true, walmartUseSavedSession: true });
    return `http://${route.host}:${port}${route.path}`;
  }

  const pageUrl = `http://${route.host}:${port}${route.path}`;
  const data = { ...FIXTURE_STORAGE_BASE };

  const productPath = route.monitorProductPath || route.sacredLockProductPath;
  if (productPath) {
    const productUrl = `http://${route.host}:${port}${productPath}`;
    // active:false prevents bgPollWatchdog from arming navigationLock during
    // routeWaitMs (poll matches the open fixture tab and sets navigationLock).
    // Target fixture pages still enter handleMonitoredATC via data-tch-fixture.
    // Live-poll invariants call START_MONITOR explicitly.
    data.monitor = {
      active: false,
      products: [
        {
          url: productUrl,
          qty: route.monitorQty || 1,
          name: `Fixture ${route.journey}`,
          oid: null,
        },
      ],
    };
    if (route.atcWaitMs > 0) {
      data.monitor.skipMonitoring = true;
    }
  }

  if (route.walmartMaxPrice > 0) {
    data.walmartMaxPrice = route.walmartMaxPrice;
  }

  await setStorage(popup, data);

  if (
    (route.invariants?.includes('wm5-pre-timeout-live-poll-cycle') ||
      route.invariants?.includes('wm5-checkout-spa-live-poll-cycle')) &&
    productPath &&
    route.path !== productPath
  ) {
    const productUrl = `http://${route.host}:${port}${productPath}`;
    await sendBg(popup, {
      type: 'START_MONITOR',
      products: [{ url: productUrl, name: `Fixture ${route.journey}`, qty: 1 }],
      refreshInterval: 1,
      dropExpectedAt: '',
      walmartSkipMonitoring: true,
    });
  }

  if (
    route.invariants?.includes('wm5-checkout-spa-timeout-clears-sacred-lock') &&
    productPath
  ) {
    const productUrl = `http://${route.host}:${port}${productPath}`;
    await sendBg(popup, { type: 'WALMART_IN_QUEUE', url: productUrl });
  }

  return pageUrl;
}

async function attachCdpConsoleCapture(page) {
  const logs = [];
  const cdp = await page.createCDPSession();
  await cdp.send('Runtime.enable');
  cdp.on('Runtime.consoleAPICalled', (ev) => {
    const parts = (ev.args || []).map((a) => {
      if (a.value !== undefined) return String(a.value);
      if (a.unserializableValue) return String(a.unserializableValue);
      return a.description || '';
    });
    const text = parts.join(' ');
    if (text.includes('[TCH]') || text.includes('[WMT]') || text.includes('[SC]')) {
      logs.push(text);
    }
  });
  return logs;
}

/** WM-5: sacred lock must survive live poll before QUEUE_TIMEOUT fires (monitored timeout routes). */
async function assertWm5PreTimeoutLivePollCycle(popup, route, page, port, logs) {
  const lockPath =
    route.monitorProductPath && route.path === route.monitorProductPath
      ? route.monitorProductPath
      : route.sacredLockProductPath;
  if (!lockPath) {
    throw new Error(`wm5-pre-timeout-live-poll-cycle requires lock path on ${route.path}`);
  }
  const lockUrl = `http://${route.host}:${port}${lockPath}`;
  const normLockUrl = normalizeProductUrl(lockUrl);
  const pageUrl = `http://${route.host}:${port}${route.path}`;

  let initialInQueue = [];
  for (let i = 0; i < 16; i++) {
    await new Promise((r) => setTimeout(r, 40));
    const initial = await sendBg(popup, { type: 'GET_MONITOR_STATUS' });
    initialInQueue = initial?.inQueueUrls || [];
    if (initialInQueue.some((u) => normalizeProductUrl(u) === normLockUrl)) break;
  }
  assert.ok(
    initialInQueue.some((u) => normalizeProductUrl(u) === normLockUrl),
    `FIX-3 WM-5: pre-timeout live poll expects sacred lock on ${normLockUrl} before QUEUE_TIMEOUT, got inQueueUrls=${JSON.stringify(initialInQueue)}`
  );

  if ((route.invariants || []).includes('wm5-sacred-repeated-nav-failed')) {
    await assertWm5SacredRepeatedNavFailed(popup, route, port);
  }

  // Page reload during live poll (with productUrl) must re-arm sacred lock before QUEUE_TIMEOUT.
  await new Promise((r) => setTimeout(r, 50));
  await page.reload({ waitUntil: 'domcontentloaded' });
  await new Promise((r) => setTimeout(r, 2000));
  const afterReload = await sendBg(popup, { type: 'GET_MONITOR_STATUS' });
  const reloadInQueue = afterReload?.inQueueUrls || [];
  const reloadNavLock = afterReload?.navigationLock || [];
  assert.ok(
    reloadInQueue.some((u) => normalizeProductUrl(u) === normLockUrl),
    `FIX-3 WM-5: pre-timeout reload must preserve sacred lock on ${normLockUrl}, got inQueueUrls=${JSON.stringify(reloadInQueue)}`
  );
  assert.equal(
    pollWouldSkipNavigation(normLockUrl, new Set(reloadInQueue), new Set(reloadNavLock)),
    true,
    `FIX-3 WM-5: pre-timeout reload must skip navigate while sacred lock holds on ${normLockUrl}`
  );
  if (route.path.includes('/qp/')) {
    assert.ok(
      logs.filter((l) => l.includes('/qp waiting room detected')).length >= 2,
      `FIX-3 WM-5: pre-timeout /qp reload must re-detect waiting room on ${pageUrl}, got: ${logs.slice(-8).join(' | ') || '(none)'}`
    );
  } else if (route.path.includes('checkout')) {
    assert.ok(
      logs.filter((l) => l.includes('Queue detected')).length >= 2,
      `FIX-3 WM-5: pre-timeout checkout reload must re-detect queue on ${pageUrl}, got: ${logs.slice(-8).join(' | ') || '(none)'}`
    );
  } else {
    assert.ok(
      logs.filter((l) => l.includes('Product-page queue detected')).length >= 2,
      `FIX-3 WM-5: pre-timeout product-page reload must re-detect queue on ${pageUrl}, got: ${logs.slice(-8).join(' | ') || '(none)'}`
    );
  }

  await new Promise((r) => setTimeout(r, 50));
  const navFailTypes = ['WALMART_NAV_FAILED', 'NAV_FAILED'];
  if ((route.invariants || []).includes('wm5-product-queue-cross-live-poll-cycle')) {
    navFailTypes.push('WALMART_NAV_FAILED', 'NAV_FAILED');
  }
  for (let i = 0; i < navFailTypes.length; i++) {
    await sendBg(popup, { type: navFailTypes[i], url: lockUrl });
    await new Promise((r) => setTimeout(r, i < 2 ? 100 : 650));
    const cycle = await sendBg(popup, { type: 'GET_MONITOR_STATUS' });
    const cycleInQueue = cycle?.inQueueUrls || [];
    const cycleNavLock = cycle?.navigationLock || [];
    assert.ok(
      cycleInQueue.some((u) => normalizeProductUrl(u) === normLockUrl),
      `FIX-3 WM-5: pre-timeout live poll cycle ${i + 1} must preserve sacred lock on ${normLockUrl} before QUEUE_TIMEOUT after ${navFailTypes[i]}, got inQueueUrls=${JSON.stringify(cycleInQueue)}`
    );
    assert.ok(
      !cycleNavLock.some((u) => normalizeProductUrl(u) === normLockUrl),
      `FIX-3 WM-5: pre-timeout cycle ${i + 1} must not re-arm navigationLock on ${normLockUrl} after ${navFailTypes[i]}, got ${JSON.stringify(cycleNavLock)}`
    );
    assert.equal(
      pollWouldSkipNavigation(normLockUrl, new Set(cycleInQueue), new Set(cycleNavLock)),
      true,
      `FIX-3 WM-5: pre-timeout live poll cycle ${i + 1} must skip navigate while sacred lock holds on ${normLockUrl}`
    );
  }

  // Cross-page product-tab routes START_MONITOR before navigation; stop poll so
  // post-QUEUE_TIMEOUT navigate to the monitored queue product cannot re-arm inQueueUrls.
  if (route.path.startsWith('/ip/') && route.path !== lockPath) {
    await sendBg(popup, { type: 'STOP_MONITOR' });
    await new Promise((r) => setTimeout(r, 300));
  }
}

/**
 * WM-4/WM-5: cross-page queue live poll — tab on /qp or /checkout while monitor keys
 * a distinct product URL; sacred lock must key monitor productUrl, not the queue tab URL.
 */
async function assertWm4CrossLivePollCycle(popup, route, page, port, logs) {
  const crossTag = (route.invariants || []).find((i) =>
    i === 'wm4-qp-cross-live-poll-cycle' || i === 'wm4-checkout-cross-live-poll-cycle'
  );
  if (!crossTag || !route.crossMonitorProductPath) {
    throw new Error(`wm4 cross live poll requires crossMonitorProductPath on ${route.path}`);
  }
  const lockUrl = `http://${route.host}:${port}${route.crossMonitorProductPath}`;
  const normLockUrl = normalizeProductUrl(lockUrl);
  const pageUrl = `http://${route.host}:${port}${route.path}`;
  const normPageUrl = normalizeProductUrl(pageUrl);

  await sendBg(popup, {
    type: 'START_MONITOR',
    products: [{ url: lockUrl, name: `Fixture WM-4 cross ${route.journey}`, qty: 1 }],
    refreshInterval: 1,
    dropExpectedAt: '',
    walmartSkipMonitoring: true,
  });
  await new Promise((r) => setTimeout(r, 800));
  // Re-init queue tab with monitor productUrl so WALMART_IN_QUEUE keys the monitor URL (WM-4).
  await page.reload({ waitUntil: 'domcontentloaded' });
  await new Promise((r) => setTimeout(r, 2000));

  let initialInQueue = [];
  for (let i = 0; i < 16; i++) {
    await new Promise((r) => setTimeout(r, 40));
    const initial = await sendBg(popup, { type: 'GET_MONITOR_STATUS' });
    initialInQueue = initial?.inQueueUrls || [];
    if (initialInQueue.some((u) => normalizeProductUrl(u) === normLockUrl)) break;
  }
  assert.ok(
    initialInQueue.some((u) => normalizeProductUrl(u) === normLockUrl),
    `FIX-3 WM-4: cross live poll expects sacred lock on monitor ${normLockUrl}, got inQueueUrls=${JSON.stringify(initialInQueue)}`
  );
  assert.ok(
    !initialInQueue.some((u) => normalizeProductUrl(u) === normPageUrl),
    `FIX-3 WM-4: cross live poll must not sacred-lock queue tab ${normPageUrl} on start`
  );

  await page.reload({ waitUntil: 'domcontentloaded' });
  await new Promise((r) => setTimeout(r, 2000));
  const afterReload = await sendBg(popup, { type: 'GET_MONITOR_STATUS' });
  const reloadInQueue = afterReload?.inQueueUrls || [];
  const reloadNavLock = afterReload?.navigationLock || [];
  assert.ok(
    reloadInQueue.some((u) => normalizeProductUrl(u) === normLockUrl),
    `FIX-3 WM-4: cross reload must preserve sacred lock on ${normLockUrl}, got inQueueUrls=${JSON.stringify(reloadInQueue)}`
  );
  assert.ok(
    !reloadInQueue.some((u) => normalizeProductUrl(u) === normPageUrl),
    `FIX-3 WM-4: cross reload must not sacred-lock queue tab ${normPageUrl}`
  );
  assert.equal(
    pollWouldSkipNavigation(normLockUrl, new Set(reloadInQueue), new Set(reloadNavLock)),
    true,
    `FIX-3 WM-4: cross reload must skip navigate while sacred lock holds on ${normLockUrl}`
  );
  if (route.path.includes('/qp/')) {
    assert.ok(
      logs.filter((l) => l.includes('/qp waiting room detected')).length >= 2,
      `FIX-3 WM-4: cross /qp reload must re-detect waiting room on ${pageUrl}, got: ${logs.slice(-8).join(' | ') || '(none)'}`
    );
  } else if (route.path.includes('checkout')) {
    assert.ok(
      logs.filter((l) => l.includes('Queue detected')).length >= 2,
      `FIX-3 WM-4: cross checkout reload must re-detect queue on ${pageUrl}, got: ${logs.slice(-8).join(' | ') || '(none)'}`
    );
  }

  const navFailTypes = ['WALMART_NAV_FAILED', 'NAV_FAILED', 'WALMART_NAV_FAILED', 'NAV_FAILED'];
  for (let i = 0; i < navFailTypes.length; i++) {
    await sendBg(popup, { type: navFailTypes[i], url: lockUrl });
    await new Promise((r) => setTimeout(r, i < 2 ? 100 : 650));
    const cycle = await sendBg(popup, { type: 'GET_MONITOR_STATUS' });
    const cycleInQueue = cycle?.inQueueUrls || [];
    const cycleNavLock = cycle?.navigationLock || [];
    assert.ok(
      cycleInQueue.some((u) => normalizeProductUrl(u) === normLockUrl),
      `FIX-3 WM-4: cross live poll cycle ${i + 1} must preserve sacred lock on ${normLockUrl} after ${navFailTypes[i]}, got inQueueUrls=${JSON.stringify(cycleInQueue)}`
    );
    assert.ok(
      !cycleNavLock.some((u) => normalizeProductUrl(u) === normLockUrl),
      `FIX-3 WM-4: cross cycle ${i + 1} must not re-arm navigationLock on ${normLockUrl} after ${navFailTypes[i]}, got ${JSON.stringify(cycleNavLock)}`
    );
    assert.equal(
      pollWouldSkipNavigation(normLockUrl, new Set(cycleInQueue), new Set(cycleNavLock)),
      true,
      `FIX-3 WM-4: cross live poll cycle ${i + 1} must skip navigate while sacred lock holds on ${normLockUrl}`
    );
    assert.notEqual(
      normPageUrl,
      normLockUrl,
      `${crossTag}: cycle ${i + 1} sacred lock must key monitor productUrl not tab URL`
    );
    assert.ok(
      !cycleInQueue.some((u) => normalizeProductUrl(u) === normPageUrl),
      `FIX-3 WM-4: cross live poll cycle ${i + 1} must not sacred-lock queue tab ${normPageUrl} after ${navFailTypes[i]}`
    );
  }

  await sendBg(popup, { type: 'STOP_MONITOR' });
  await new Promise((r) => setTimeout(r, 300));
}

/** WM-5: checkout SPA stall with pre-armed sacred lock must survive pre-timeout live poll. */
async function assertWm5CheckoutSpaLivePollCycle(popup, route, page, port, logs) {
  if (!route.monitorProductPath) {
    throw new Error(`wm5-checkout-spa-live-poll-cycle requires monitorProductPath on ${route.path}`);
  }
  const lockUrl = `http://${route.host}:${port}${route.monitorProductPath}`;
  const normLockUrl = normalizeProductUrl(lockUrl);

  let initialInQueue = [];
  for (let i = 0; i < 16; i++) {
    await new Promise((r) => setTimeout(r, 40));
    const initial = await sendBg(popup, { type: 'GET_MONITOR_STATUS' });
    initialInQueue = initial?.inQueueUrls || [];
    if (initialInQueue.some((u) => normalizeProductUrl(u) === normLockUrl)) break;
  }
  assert.ok(
    initialInQueue.some((u) => normalizeProductUrl(u) === normLockUrl),
    `FIX-3 WM-5: checkout SPA live poll expects sacred lock on ${normLockUrl}, got inQueueUrls=${JSON.stringify(initialInQueue)}`
  );

  await new Promise((r) => setTimeout(r, 50));
  await page.reload({ waitUntil: 'domcontentloaded' });
  await new Promise((r) => setTimeout(r, 2000));
  const afterReload = await sendBg(popup, { type: 'GET_MONITOR_STATUS' });
  const reloadInQueue = afterReload?.inQueueUrls || [];
  const reloadNavLock = afterReload?.navigationLock || [];
  assert.ok(
    reloadInQueue.some((u) => normalizeProductUrl(u) === normLockUrl),
    `FIX-3 WM-5: checkout SPA reload must preserve sacred lock on ${normLockUrl}, got inQueueUrls=${JSON.stringify(reloadInQueue)}`
  );
  assert.equal(
    pollWouldSkipNavigation(normLockUrl, new Set(reloadInQueue), new Set(reloadNavLock)),
    true,
    `FIX-3 WM-5: checkout SPA reload must skip navigate while sacred lock holds on ${normLockUrl}`
  );
  assert.ok(
    !logs.some((l) => l.includes('releasing sacred lock for poll recovery')),
    `FIX-3 WM-5: checkout SPA live poll must not release sacred lock before timeout on ${route.path}`
  );

  const navFailTypes = ['WALMART_NAV_FAILED', 'NAV_FAILED'];
  if ((route.invariants || []).includes('wm5-checkout-spa-cross-live-poll-cycle')) {
    navFailTypes.push('WALMART_NAV_FAILED', 'NAV_FAILED');
  }
  for (let i = 0; i < navFailTypes.length; i++) {
    await sendBg(popup, { type: navFailTypes[i], url: lockUrl });
    await new Promise((r) => setTimeout(r, i < 2 ? 100 : 650));
    const cycle = await sendBg(popup, { type: 'GET_MONITOR_STATUS' });
    const cycleInQueue = cycle?.inQueueUrls || [];
    const cycleNavLock = cycle?.navigationLock || [];
    assert.ok(
      cycleInQueue.some((u) => normalizeProductUrl(u) === normLockUrl),
      `FIX-3 WM-5: checkout SPA live poll cycle ${i + 1} must preserve sacred lock on ${normLockUrl} before timeout after ${navFailTypes[i]}, got inQueueUrls=${JSON.stringify(cycleInQueue)}`
    );
    assert.ok(
      !cycleNavLock.some((u) => normalizeProductUrl(u) === normLockUrl),
      `FIX-3 WM-5: checkout SPA cycle ${i + 1} must not re-arm navigationLock on ${normLockUrl} after ${navFailTypes[i]}, got ${JSON.stringify(cycleNavLock)}`
    );
    assert.equal(
      pollWouldSkipNavigation(normLockUrl, new Set(cycleInQueue), new Set(cycleNavLock)),
      true,
      `FIX-3 WM-5: checkout SPA live poll cycle ${i + 1} must skip navigate while sacred lock holds on ${normLockUrl}`
    );
    if ((route.invariants || []).includes('wm5-checkout-spa-cross-live-poll-cycle')) {
      const pageUrl = `http://${route.host}:${port}${route.path}`;
      assert.notEqual(
        normalizeProductUrl(pageUrl),
        normLockUrl,
        `FIX-3 WM-5: checkout SPA cross live poll cycle ${i + 1} sacred lock must key monitor productUrl not tab URL`
      );
    }
  }
}

/** WM-5: repeated NAV_FAILED keyed on monitor productUrl — sacred lock must survive (cross-page sacred routes). */
async function assertWm5SacredRepeatedNavFailed(popup, route, port) {
  const lockPath = route.monitorProductPath || route.sacredLockProductPath;
  if (!lockPath) {
    throw new Error(
      `wm5-sacred-repeated-nav-failed requires monitorProductPath or sacredLockProductPath on ${route.path}`
    );
  }
  const lockUrl = `http://${route.host}:${port}${lockPath}`;
  const normLockUrl = normalizeProductUrl(lockUrl);
  const pageUrl = `http://${route.host}:${port}${route.path}`;
  const normPageUrl = normalizeProductUrl(pageUrl);
  const isCross = normPageUrl !== normLockUrl;

  let initialInQueue = [];
  for (let i = 0; i < 16; i++) {
    await new Promise((r) => setTimeout(r, 40));
    const initial = await sendBg(popup, { type: 'GET_MONITOR_STATUS' });
    initialInQueue = initial?.inQueueUrls || [];
    if (initialInQueue.some((u) => normalizeProductUrl(u) === normLockUrl)) break;
  }
  assert.ok(
    initialInQueue.some((u) => normalizeProductUrl(u) === normLockUrl),
    `FIX-3 WM-5: wm5-sacred-repeated-nav-failed expects sacred lock on ${normLockUrl}, got inQueueUrls=${JSON.stringify(initialInQueue)}`
  );
  if (isCross) {
    assert.notEqual(
      normPageUrl,
      normLockUrl,
      `FIX-3 WM-5: wm5-sacred-repeated-nav-failed cross must key monitor productUrl not tab URL (${normPageUrl})`
    );
    assert.ok(
      !initialInQueue.some((u) => normalizeProductUrl(u) === normPageUrl),
      `FIX-3 WM-5: wm5-sacred-repeated-nav-failed must not sacred-lock queue tab ${normPageUrl}`
    );
  }

  const navFailTypes = ['WALMART_NAV_FAILED', 'NAV_FAILED', 'WALMART_NAV_FAILED', 'NAV_FAILED'];
  for (let i = 0; i < navFailTypes.length; i++) {
    const failUrl = isCross ? lockUrl : pageUrl;
    await sendBg(popup, { type: navFailTypes[i], url: failUrl });
    if (isCross) {
      await sendBg(popup, { type: navFailTypes[i], url: pageUrl });
    }
    const cycle = await sendBg(popup, { type: 'GET_MONITOR_STATUS' });
    const cycleInQueue = cycle?.inQueueUrls || [];
    const cycleNavLock = cycle?.navigationLock || [];
    assert.ok(
      cycleInQueue.some((u) => normalizeProductUrl(u) === normLockUrl),
      `FIX-3 WM-5: wm5-sacred-repeated-nav-failed cycle ${i + 1} must preserve sacred lock on ${normLockUrl} after ${navFailTypes[i]}, got inQueueUrls=${JSON.stringify(cycleInQueue)}`
    );
    assert.ok(
      !cycleNavLock.some((u) => normalizeProductUrl(u) === normLockUrl),
      `FIX-3 WM-5: wm5-sacred-repeated-nav-failed cycle ${i + 1} must clear navigationLock on ${normLockUrl} after ${navFailTypes[i]}, got ${JSON.stringify(cycleNavLock)}`
    );
    if (isCross) {
      assert.ok(
        !cycleInQueue.some((u) => normalizeProductUrl(u) === normPageUrl),
        `FIX-3 WM-5: wm5-sacred-repeated-nav-failed cycle ${i + 1} must not sacred-lock tab ${normPageUrl} after ${navFailTypes[i]}`
      );
    }
    assert.equal(
      pollWouldSkipNavigation(normLockUrl, new Set(cycleInQueue), new Set(cycleNavLock)),
      true,
      `FIX-3 WM-5: wm5-sacred-repeated-nav-failed cycle ${i + 1} must skip navigate while sacred lock holds on ${normLockUrl}`
    );
  }
}

async function assertRouteInvariants(popup, route, logs, page, port) {
  const invariants = route.invariants || [];
  if (!invariants.length) return;

  const status = await sendBg(popup, { type: 'GET_MONITOR_STATUS' });
  const inQueue = status?.inQueueUrls || [];
  const pageUrl = `http://${route.host}:${port}${route.path}`;
  const normPageUrl = normalizeProductUrl(pageUrl);

  if (invariants.includes('no-sacred-lock')) {
    assert.equal(
      inQueue.length,
      0,
      `FIX-3 ${route.journey}: pre-drop/FCFS must not arm sacred lock on ${pageUrl}, got inQueueUrls=${JSON.stringify(inQueue)}`
    );
    assert.ok(
      !logs.some((l) => l.includes('Product-page queue detected')),
      `FIX-3 ${route.journey}: must not enter product-page queue wait on ${pageUrl}`
    );
  }

  if (invariants.includes('sacred-lock')) {
    assert.ok(
      inQueue.some((u) => normalizeProductUrl(u) === normPageUrl),
      `FIX-3 ${route.journey}: expected sacred lock for ${normPageUrl}, got inQueueUrls=${JSON.stringify(inQueue)}`
    );
    assert.ok(
      logs.some((l) => l.includes('Product-page queue detected')),
      `FIX-3 ${route.journey}: expected product-page queue log on ${pageUrl}`
    );
  }

  if (invariants.includes('sacred-lock-qp')) {
    const productUrl = `http://${route.host}:${port}${route.sacredLockProductPath}`;
    const normProductUrl = normalizeProductUrl(productUrl);
    assert.ok(
      inQueue.some((u) => normalizeProductUrl(u) === normProductUrl),
      `FIX-3 ${route.journey}: /qp must sacred-lock product ${normProductUrl}, got inQueueUrls=${JSON.stringify(inQueue)}`
    );
    assert.ok(
      !inQueue.some((u) => normalizeProductUrl(u) === normPageUrl),
      `FIX-3 ${route.journey}: /qp page URL must not be the sacred lock key`
    );
    assert.ok(
      logs.some((l) => l.includes('/qp waiting room detected')),
      `FIX-3 ${route.journey}: expected /qp waiting room log on ${pageUrl}`
    );
    assert.ok(
      !logs.some((l) => l.includes('no productUrl in settings')),
      `FIX-3 ${route.journey}: monitored /qp must not warn about missing productUrl`
    );
  }

  if (
    invariants.includes('wm4-qp-no-producturl') &&
    !invariants.includes('wm4-qp-cross-live-poll-cycle')
  ) {
    assert.ok(
      logs.some((l) => l.includes('no productUrl in settings')),
      `FIX-3 WM-4: /qp without monitor must warn about missing productUrl on ${pageUrl}, got: ${logs.slice(0, 10).join(' | ') || '(none)'}`
    );
    assert.ok(
      logs.some((l) => l.includes('/qp waiting room detected')),
      `FIX-3 WM-4: expected /qp waiting room log on ${pageUrl}`
    );
  }

  if (invariants.includes('wm4-checkout-no-producturl')) {
    assert.ok(
      logs.some((l) => l.includes('no productUrl in settings')),
      `FIX-3 WM-4: /checkout without monitor must warn about missing productUrl on ${pageUrl}, got: ${logs.slice(0, 10).join(' | ') || '(none)'}`
    );
    assert.ok(
      logs.some((l) => l.includes('Queue detected')),
      `FIX-3 WM-4: expected checkout queue log on ${pageUrl}`
    );
  }

  if (invariants.includes('wm4-qp-timeout-no-producturl')) {
    assert.ok(
      logs.some((l) => l.includes('no productUrl in settings')),
      `FIX-3 WM-6: /qp timeout without monitor must warn missing productUrl on ${pageUrl}`
    );
    assert.ok(
      logs.some((l) => l.includes('/qp waiting room timeout') && l.includes('no productUrl')),
      `FIX-3 WM-6: /qp timeout must log no-productUrl NAV_FAILED path on ${pageUrl}, got: ${logs.slice(-10).join(' | ') || '(none)'}`
    );
    const after = await sendBg(popup, { type: 'GET_MONITOR_STATUS' });
    assert.equal(
      (after?.inQueueUrls || []).length,
      0,
      `FIX-3 WM-6: /qp timeout without productUrl must not arm inQueueUrls on ${pageUrl}`
    );
  }

  if (invariants.includes('wm4-checkout-timeout-no-producturl')) {
    assert.ok(
      logs.some((l) => l.includes('no productUrl in settings')),
      `FIX-3 WM-6: checkout queue timeout without monitor must warn missing productUrl on ${pageUrl}`
    );
    assert.ok(
      logs.some((l) => l.includes('Queue timeout') && l.includes('no productUrl')),
      `FIX-3 WM-6: checkout queue timeout must log no-productUrl NAV_FAILED path on ${pageUrl}, got: ${logs.slice(-10).join(' | ') || '(none)'}`
    );
    const after = await sendBg(popup, { type: 'GET_MONITOR_STATUS' });
    assert.equal(
      (after?.inQueueUrls || []).length,
      0,
      `FIX-3 WM-6: checkout queue timeout without productUrl must not arm inQueueUrls on ${pageUrl}`
    );
  }

  if (invariants.includes('wm4-qp-timeout-with-producturl')) {
    const productUrl = `http://${route.host}:${port}${route.sacredLockProductPath}`;
    const normProductUrl = normalizeProductUrl(productUrl);
    assert.ok(
      logs.some((l) => l.includes('/qp waiting room detected')),
      `FIX-3 WM-5: monitored /qp timeout must enter waiting room on ${pageUrl}`
    );
    assert.ok(
      !logs.some((l) => l.includes('no productUrl in settings')),
      `FIX-3 WM-5: monitored /qp timeout must not warn missing productUrl on ${pageUrl}`
    );
    assert.ok(
      logs.some((l) => l.includes('/qp waiting room timeout')),
      `FIX-3 WM-5: monitored /qp timeout must log timeout on ${pageUrl}, got: ${logs.slice(-10).join(' | ') || '(none)'}`
    );
    assert.ok(
      !logs.some((l) => l.includes('/qp waiting room timeout') && l.includes('no productUrl')),
      `FIX-3 WM-5: monitored /qp timeout must use QUEUE_TIMEOUT path (not NAV_FAILED) on ${pageUrl}`
    );
    const after = await sendBg(popup, { type: 'GET_MONITOR_STATUS' });
    const afterInQueue = after?.inQueueUrls || [];
    const afterNavLock = after?.navigationLock || [];
    assert.equal(
      afterInQueue.length,
      0,
      `FIX-3 WM-5: monitored /qp timeout must clear inQueueUrls on ${pageUrl}, got ${JSON.stringify(afterInQueue)}`
    );
    if (!invariants.includes('wm5-poll-recovery-rearm')) {
      assert.ok(
        !afterNavLock.some((u) => normalizeProductUrl(u) === normProductUrl),
        `FIX-3 WM-5: monitored /qp timeout must clear navigationLock for ${normProductUrl}, got ${JSON.stringify(afterNavLock)}`
      );
    }
  }

  if (invariants.includes('wm5-product-queue-timeout')) {
    const productUrl = `http://${route.host}:${port}${route.monitorProductPath || route.path}`;
    const normProductUrl = normalizeProductUrl(productUrl);
    assert.ok(
      logs.some((l) => l.includes('Product-page queue detected')),
      `FIX-3 WM-5: product-page queue timeout must enter queue wait on ${pageUrl}`
    );
    assert.ok(
      logs.some((l) => l.includes('Product-page queue wait timed out')),
      `FIX-3 WM-5: product-page queue timeout must log timeout on ${pageUrl}, got: ${logs.slice(-10).join(' | ') || '(none)'}`
    );
    assert.ok(
      !logs.some((l) => l.includes('Queue timeout') && l.includes('no productUrl')),
      `FIX-3 WM-5: product-page queue timeout must use QUEUE_TIMEOUT path (not NAV_FAILED) on ${pageUrl}`
    );
    const after = await sendBg(popup, { type: 'GET_MONITOR_STATUS' });
    const afterInQueue = after?.inQueueUrls || [];
    const afterNavLock = after?.navigationLock || [];
    assert.equal(
      afterInQueue.length,
      0,
      `FIX-3 WM-5: product-page queue timeout must clear inQueueUrls on ${pageUrl}, got ${JSON.stringify(afterInQueue)}`
    );
    if (!invariants.includes('wm5-poll-recovery-rearm')) {
      assert.ok(
        !afterNavLock.some((u) => normalizeProductUrl(u) === normProductUrl),
        `FIX-3 WM-5: product-page queue timeout must clear navigationLock for ${normProductUrl}, got ${JSON.stringify(afterNavLock)}`
      );
    }
  }

  if (invariants.includes('wm4-checkout-timeout-with-producturl')) {
    const productUrl = `http://${route.host}:${port}${route.sacredLockProductPath}`;
    const normProductUrl = normalizeProductUrl(productUrl);
    assert.ok(
      logs.some((l) => l.includes('Queue detected')),
      `FIX-3 WM-5: monitored checkout timeout must enter queue wait on ${pageUrl}`
    );
    assert.ok(
      !logs.some((l) => l.includes('no productUrl in settings')),
      `FIX-3 WM-5: monitored checkout timeout must not warn missing productUrl on ${pageUrl}`
    );
    assert.ok(
      logs.some((l) => l.includes('Queue wait timed out')),
      `FIX-3 WM-5: monitored checkout timeout must log timeout on ${pageUrl}, got: ${logs.slice(-10).join(' | ') || '(none)'}`
    );
    assert.ok(
      !logs.some((l) => l.includes('Queue timeout') && l.includes('no productUrl')),
      `FIX-3 WM-5: monitored checkout timeout must use QUEUE_TIMEOUT path (not NAV_FAILED) on ${pageUrl}`
    );
    const after = await sendBg(popup, { type: 'GET_MONITOR_STATUS' });
    const afterInQueue = after?.inQueueUrls || [];
    const afterNavLock = after?.navigationLock || [];
    assert.equal(
      afterInQueue.length,
      0,
      `FIX-3 WM-5: monitored checkout timeout must clear inQueueUrls on ${pageUrl}, got ${JSON.stringify(afterInQueue)}`
    );
    if (!invariants.includes('wm5-poll-recovery-rearm')) {
      assert.ok(
        !afterNavLock.some((u) => normalizeProductUrl(u) === normProductUrl),
        `FIX-3 WM-5: monitored checkout timeout must clear navigationLock for ${normProductUrl}, got ${JSON.stringify(afterNavLock)}`
      );
    }
  }

  if (invariants.includes('wm5-queue-timeout-clears-sacred-lock')) {
    const lockPath =
      route.monitorProductPath && route.path === route.monitorProductPath
        ? route.monitorProductPath
        : route.sacredLockProductPath;
    const productUrl = `http://${route.host}:${port}${lockPath}`;
    const normProductUrl = normalizeProductUrl(productUrl);
    const after = await sendBg(popup, { type: 'GET_MONITOR_STATUS' });
    const afterInQueue = after?.inQueueUrls || [];
    const afterNavLock = after?.navigationLock || [];
    assert.equal(
      afterInQueue.length,
      0,
      `FIX-3 WM-5: QUEUE_TIMEOUT must release sacred lock on ${pageUrl}, got inQueueUrls=${JSON.stringify(afterInQueue)}`
    );
    if (!invariants.includes('wm5-poll-recovery-rearm')) {
      assert.ok(
        !afterNavLock.some((u) => normalizeProductUrl(u) === normProductUrl),
        `FIX-3 WM-5: QUEUE_TIMEOUT must clear navigationLock for ${normProductUrl}, got ${JSON.stringify(afterNavLock)}`
      );
      const pollAfter = pollWouldSkipNavigation(
        normProductUrl,
        new Set(afterInQueue.map(normalizeProductUrl)),
        new Set(afterNavLock.map(normalizeProductUrl))
      );
      assert.equal(
        pollAfter,
        false,
        `FIX-3 WM-5: background poll must be able to re-navigate after QUEUE_TIMEOUT on ${normProductUrl}`
      );
    }
  }

  if (invariants.includes('wm6-price-guard-timeout')) {
    assert.ok(
      logs.some((l) => l.includes('Price guard') && l.includes('no sacred lock')),
      `FIX-3 WM-6: price-guard must log no-sacred-lock wait on ${pageUrl}, got: ${logs.slice(0, 10).join(' | ') || '(none)'}`
    );
    assert.ok(
      logs.some((l) => l.includes('Price guard wait timed out')),
      `FIX-3 WM-6: price-guard timeout must log timed out on ${pageUrl}, got: ${logs.slice(-10).join(' | ') || '(none)'}`
    );
    assert.ok(
      !logs.some((l) => l.includes('Product-page queue detected')),
      `FIX-3 WM-6: price-guard timeout must not enter product-page queue wait on ${pageUrl}`
    );
    const productUrl = route.monitorProductPath
      ? `http://${route.host}:${port}${route.monitorProductPath}`
      : pageUrl;
    const normProductUrl = normalizeProductUrl(productUrl);
    const after = await sendBg(popup, { type: 'GET_MONITOR_STATUS' });
    const afterInQueue = after?.inQueueUrls || [];
    const afterNavLock = after?.navigationLock || [];
    assert.equal(
      afterInQueue.length,
      0,
      `FIX-3 WM-6: price-guard timeout must not arm inQueueUrls on ${pageUrl}, got ${JSON.stringify(afterInQueue)}`
    );
    assert.ok(
      !afterNavLock.some((u) => normalizeProductUrl(u) === normProductUrl),
      `FIX-3 WM-6: price-guard timeout must clear navigationLock for ${normProductUrl}, got ${JSON.stringify(afterNavLock)}`
    );
  }

  if (invariants.includes('wm6-checkout-spa-timeout')) {
    assert.ok(
      logs.some((l) => l.includes('wmHandleCheckout timed out')),
      `FIX-3 WM-6: checkout SPA timeout must log timed out on ${pageUrl}, got: ${logs.slice(-10).join(' | ') || '(none)'}`
    );
    assert.ok(
      logs.some(
        (l) =>
          l.includes('releasing navigation lock') ||
          l.includes('releasing sacred lock for poll recovery')
      ),
      `FIX-3 WM-6: checkout SPA timeout must log lock release on ${pageUrl}, got: ${logs.slice(-10).join(' | ') || '(none)'}`
    );
    const productUrl = route.monitorProductPath
      ? `http://${route.host}:${port}${route.monitorProductPath}`
      : pageUrl;
    const normProductUrl = normalizeProductUrl(productUrl);
    const after = await sendBg(popup, { type: 'GET_MONITOR_STATUS' });
    const afterInQueue = after?.inQueueUrls || [];
    const afterNavLock = after?.navigationLock || [];
    assert.equal(
      afterInQueue.length,
      0,
      `FIX-3 WM-6: checkout SPA timeout must not arm inQueueUrls on ${pageUrl}, got ${JSON.stringify(afterInQueue)}`
    );
    assert.ok(
      !afterNavLock.some((u) => normalizeProductUrl(u) === normProductUrl),
      `FIX-3 WM-6: checkout SPA timeout must clear navigationLock for ${normProductUrl}, got ${JSON.stringify(afterNavLock)}`
    );
  }

  if (invariants.includes('wm5-checkout-spa-timeout-clears-sacred-lock')) {
    assert.ok(
      logs.some((l) => l.includes('wmHandleCheckout timed out')),
      `FIX-3 WM-5: checkout SPA timeout must log timed out on ${pageUrl}, got: ${logs.slice(-10).join(' | ') || '(none)'}`
    );
    assert.ok(
      logs.some((l) => l.includes('releasing sacred lock for poll recovery')),
      `FIX-3 WM-5: checkout SPA timeout with sacred lock must log sacred lock release on ${pageUrl}, got: ${logs.slice(-10).join(' | ') || '(none)'}`
    );
    const productUrl = route.monitorProductPath
      ? `http://${route.host}:${port}${route.monitorProductPath}`
      : pageUrl;
    const normProductUrl = normalizeProductUrl(productUrl);
    const after = await sendBg(popup, { type: 'GET_MONITOR_STATUS' });
    const afterInQueue = after?.inQueueUrls || [];
    const afterNavLock = after?.navigationLock || [];
    assert.equal(
      afterInQueue.length,
      0,
      `FIX-3 WM-5: checkout SPA timeout must clear inQueueUrls on ${pageUrl}, got ${JSON.stringify(afterInQueue)}`
    );
    assert.ok(
      !afterNavLock.some((u) => normalizeProductUrl(u) === normProductUrl),
      `FIX-3 WM-5: checkout SPA timeout must clear navigationLock for ${normProductUrl}, got ${JSON.stringify(afterNavLock)}`
    );
  }

  if (invariants.includes('sacred-lock-checkout')) {
    const productUrl = `http://${route.host}:${port}${route.sacredLockProductPath}`;
    const normProductUrl = normalizeProductUrl(productUrl);
    assert.ok(
      inQueue.some((u) => normalizeProductUrl(u) === normProductUrl),
      `FIX-3 ${route.journey}: expected sacred lock on product ${normProductUrl}, got inQueueUrls=${JSON.stringify(inQueue)}`
    );
    assert.ok(
      !inQueue.some((u) => normalizeProductUrl(u) === normPageUrl),
      `FIX-3 ${route.journey}: checkout URL must not be the sacred lock key`
    );
    assert.ok(
      logs.some((l) => l.includes('Queue detected')),
      `FIX-3 ${route.journey}: expected checkout queue log on ${pageUrl}`
    );
  }

  if (invariants.includes('tgt4-manual-review')) {
    assert.ok(
      logs.some((l) => l.includes('[TCH] review reached')),
      `FIX-3 TGT-4: expected review reached on ${pageUrl}, got: ${logs.slice(0, 8).join(' | ') || '(none)'}`
    );
    assert.ok(
      !logs.some((l) => l.includes('autoPlaceOrder: clicking Place Order')),
      `FIX-3 TGT-4: must not auto-click Place Order when autoPlaceOrder is off`
    );
    const clicked = await page.evaluate(() => {
      const btn = document.querySelector('[data-test="placeOrderButton"]');
      return btn?.dataset?.tchFixtureClicked === '1';
    });
    assert.equal(clicked, false, 'FIX-3 TGT-4: Place Order button must remain unclicked');
  }

  if (invariants.includes('tgt-checkout-signin')) {
    assert.ok(
      logs.some((l) => l.includes('checkout pending: signin')),
      `FIX-3 TGT-4: expected signin pending on ${pageUrl}, got: ${logs.slice(0, 10).join(' | ') || '(none)'}`
    );
    assert.ok(
      logs.some((l) => l.includes('waiting for shipping/payment (no reload)')),
      `FIX-3 TGT-4: signin gate must wait without reload on ${pageUrl}`
    );
    assert.ok(
      !logs.some((l) => l.includes('[TCH] review reached')),
      `FIX-3 TGT-4: signin gate must not reach review on ${pageUrl}`
    );
    assert.ok(
      !logs.some((l) => l.includes('retry attempt')),
      `FIX-3 TGT-4: signin gate must not schedule checkout retry on ${pageUrl}`
    );
    assert.ok(
      !logs.some((l) => l.includes('autoPlaceOrder: clicking Place Order')),
      `FIX-3 TGT-4: signin gate must not auto-click Place Order on ${pageUrl}`
    );
    const after = await sendBg(popup, { type: 'GET_MONITOR_STATUS' });
    assert.equal(
      after?.inQueueUrls?.length || 0,
      0,
      `FIX-3 TGT-4: signin gate must not arm inQueueUrls on ${pageUrl}, got ${JSON.stringify(after?.inQueueUrls || [])}`
    );
  }

  if (invariants.includes('sc2-cart-checkout')) {
    assert.ok(
      logs.some((l) => l.includes('Clicking checkout button')),
      `FIX-3 SC-2: expected cart checkout click log on ${pageUrl}, got: ${logs.slice(0, 10).join(' | ') || '(none)'}`
    );
  }

  if (invariants.includes('sc4-shipping-payment-review')) {
    assert.ok(
      logs.some((l) => l.includes('Filling shipping form') || l.includes('Clicking Continue on shipping')),
      `FIX-3 SC-4: expected shipping step on ${pageUrl}, got: ${logs.slice(0, 12).join(' | ') || '(none)'}`
    );
    assert.ok(
      logs.some((l) => l.includes('Filling payment form') || l.includes('Clicking Continue on payment')),
      `FIX-3 SC-4: expected payment step on ${pageUrl}, got: ${logs.slice(0, 12).join(' | ') || '(none)'}`
    );
    assert.ok(
      logs.some((l) => l.includes('[SC] review reached')),
      `FIX-3 SC-4: expected review after SPA steps on ${pageUrl}, got: ${logs.slice(-10).join(' | ') || '(none)'}`
    );
    const after = await sendBg(popup, { type: 'GET_MONITOR_STATUS' });
    assert.equal(
      after?.inQueueUrls?.length || 0,
      0,
      `FIX-3 SC-4: checkout SPA must not arm inQueueUrls on ${pageUrl}, got ${JSON.stringify(after?.inQueueUrls || [])}`
    );
  }

  if (invariants.includes('sc4-manual-review')) {
    assert.ok(
      logs.some((l) => l.includes('[SC] review reached')),
      `FIX-3 SC-4: expected review reached on ${pageUrl}, got: ${logs.slice(0, 8).join(' | ') || '(none)'}`
    );
    assert.ok(
      !logs.some((l) => l.includes('autoPlaceOrder: clicking Place Order')),
      `FIX-3 SC-4: must not auto-click Place Order when autoPlaceOrder is off`
    );
    const clicked = await page.evaluate(() => {
      const btn = document.querySelector('[data-automation-id="place-order-btn"]');
      return btn?.dataset?.tchFixtureClicked === '1';
    });
    assert.equal(clicked, false, 'FIX-3 SC-4: Place Order button must remain unclicked');
  }

  if (invariants.includes('sc4-checkout-spa-timeout')) {
    assert.ok(
      logs.some((l) => l.includes('scHandleCheckout timed out')),
      `FIX-3 SC-4: checkout SPA timeout must log timed out on ${pageUrl}, got: ${logs.slice(-10).join(' | ') || '(none)'}`
    );
    assert.ok(
      logs.some((l) => l.includes('releasing navigation lock')),
      `FIX-3 SC-4: checkout SPA timeout must log NAV_FAILED release on ${pageUrl}, got: ${logs.slice(-10).join(' | ') || '(none)'}`
    );
    const productUrl = route.monitorProductPath
      ? `http://${route.host}:${port}${route.monitorProductPath}`
      : pageUrl;
    const normProductUrl = normalizeProductUrl(productUrl);
    const after = await sendBg(popup, { type: 'GET_MONITOR_STATUS' });
    const afterInQueue = after?.inQueueUrls || [];
    const afterNavLock = after?.navigationLock || [];
    assert.equal(
      afterInQueue.length,
      0,
      `FIX-3 SC-4: checkout SPA timeout must not arm inQueueUrls on ${pageUrl}, got ${JSON.stringify(afterInQueue)}`
    );
    assert.ok(
      !afterNavLock.some((u) => normalizeProductUrl(u) === normProductUrl),
      `FIX-3 SC-4: checkout SPA timeout must clear navigationLock for ${normProductUrl}, got ${JSON.stringify(afterNavLock)}`
    );
  }

  if (invariants.includes('tgt4-checkout-spa-timeout')) {
    assert.ok(
      logs.some((l) => l.includes('handleCheckoutStall timed out')),
      `FIX-3 TGT-4: checkout SPA timeout must log timed out on ${pageUrl}, got: ${logs.slice(-10).join(' | ') || '(none)'}`
    );
    assert.ok(
      logs.some((l) => l.includes('releasing navigation lock')),
      `FIX-3 TGT-4: checkout SPA timeout must log NAV_FAILED release on ${pageUrl}, got: ${logs.slice(-10).join(' | ') || '(none)'}`
    );
    const productUrl = route.monitorProductPath
      ? `http://${route.host}:${port}${route.monitorProductPath}`
      : pageUrl;
    const normProductUrl = normalizeProductUrl(productUrl);
    const after = await sendBg(popup, { type: 'GET_MONITOR_STATUS' });
    const afterInQueue = after?.inQueueUrls || [];
    const afterNavLock = after?.navigationLock || [];
    assert.equal(
      afterInQueue.length,
      0,
      `FIX-3 TGT-4: checkout SPA timeout must not arm inQueueUrls on ${pageUrl}, got ${JSON.stringify(afterInQueue)}`
    );
    assert.ok(
      !afterNavLock.some((u) => normalizeProductUrl(u) === normProductUrl),
      `FIX-3 TGT-4: checkout SPA timeout must clear navigationLock for ${normProductUrl}, got ${JSON.stringify(afterNavLock)}`
    );
  }

  if (invariants.includes('tgt-cart-checkout-missing')) {
    assert.ok(
      logs.some((l) => l.includes('Checkout button not found')),
      `FIX-3 TGT-4: expected cart checkout-missing log on ${pageUrl}, got: ${logs.slice(0, 10).join(' | ') || '(none)'}`
    );
    assert.ok(
      logs.some((l) => l.includes('releasing navigation lock')),
      `FIX-3 TGT-4: expected NAV_FAILED release log on cart ${pageUrl}, got: ${logs.slice(0, 10).join(' | ') || '(none)'}`
    );
    const productUrl = route.monitorProductPath
      ? `http://${route.host}:${port}${route.monitorProductPath}`
      : pageUrl;
    const normProductUrl = normalizeProductUrl(productUrl);
    const after = await sendBg(popup, { type: 'GET_MONITOR_STATUS' });
    const afterInQueue = after?.inQueueUrls || [];
    const afterNavLock = after?.navigationLock || [];
    assert.equal(
      afterInQueue.length,
      0,
      `FIX-3 TGT-4: cart checkout-missing must not arm inQueueUrls on ${pageUrl}, got ${JSON.stringify(afterInQueue)}`
    );
    assert.ok(
      !afterNavLock.some((u) => normalizeProductUrl(u) === normProductUrl),
      `FIX-3 TGT-4: cart checkout-missing must clear navigationLock for ${normProductUrl}, got ${JSON.stringify(afterNavLock)}`
    );
  }

  if (invariants.includes('sc2-cart-checkout-missing')) {
    assert.ok(
      logs.some((l) => l.includes('Checkout button not found')),
      `FIX-3 SC-2: expected cart checkout-missing log on ${pageUrl}, got: ${logs.slice(0, 10).join(' | ') || '(none)'}`
    );
    assert.ok(
      logs.some((l) => l.includes('releasing navigation lock')),
      `FIX-3 SC-2: expected NAV_FAILED release log on cart ${pageUrl}, got: ${logs.slice(0, 10).join(' | ') || '(none)'}`
    );
    const productUrl = route.monitorProductPath
      ? `http://${route.host}:${port}${route.monitorProductPath}`
      : pageUrl;
    const normProductUrl = normalizeProductUrl(productUrl);
    const after = await sendBg(popup, { type: 'GET_MONITOR_STATUS' });
    const afterInQueue = after?.inQueueUrls || [];
    const afterNavLock = after?.navigationLock || [];
    assert.equal(
      afterInQueue.length,
      0,
      `FIX-3 SC-2: cart checkout-missing must not arm inQueueUrls on ${pageUrl}, got ${JSON.stringify(afterInQueue)}`
    );
    assert.ok(
      !afterNavLock.some((u) => normalizeProductUrl(u) === normProductUrl),
      `FIX-3 SC-2: cart checkout-missing must clear navigationLock for ${normProductUrl}, got ${JSON.stringify(afterNavLock)}`
    );
  }

  if (invariants.includes('wm6-cart-checkout-missing')) {
    assert.ok(
      logs.some((l) => l.includes('Checkout button not found')),
      `FIX-3 WM-6: expected cart checkout-missing log on ${pageUrl}, got: ${logs.slice(0, 10).join(' | ') || '(none)'}`
    );
    assert.ok(
      logs.some((l) => l.includes('releasing navigation lock')),
      `FIX-3 WM-6: expected NAV_FAILED release log on cart ${pageUrl}, got: ${logs.slice(0, 10).join(' | ') || '(none)'}`
    );
    const productUrl = route.monitorProductPath
      ? `http://${route.host}:${port}${route.monitorProductPath}`
      : pageUrl;
    const normProductUrl = normalizeProductUrl(productUrl);
    const after = await sendBg(popup, { type: 'GET_MONITOR_STATUS' });
    const afterInQueue = after?.inQueueUrls || [];
    const afterNavLock = after?.navigationLock || [];
    assert.equal(
      afterInQueue.length,
      0,
      `FIX-3 WM-6: cart checkout-missing must not arm inQueueUrls on ${pageUrl}, got ${JSON.stringify(afterInQueue)}`
    );
    assert.ok(
      !afterNavLock.some((u) => normalizeProductUrl(u) === normProductUrl),
      `FIX-3 WM-6: cart checkout-missing must clear navigationLock for ${normProductUrl}, got ${JSON.stringify(afterNavLock)}`
    );
  }

  if (invariants.includes('wm6-cart-live-poll-cycle')) {
    const monitorUrl = route.monitorProductPath
      ? `http://${route.host}:${port}${route.monitorProductPath}`
      : pageUrl;
    const normMonitorUrl = normalizeProductUrl(monitorUrl);

    // Live background poll: cart checkout-missing NAV_FAILED must never arm sacred lock.
    await sendBg(popup, {
      type: 'START_MONITOR',
      products: [{ url: monitorUrl, name: `Fixture WM-6 cart ${route.journey}`, qty: 1 }],
      refreshInterval: 1,
      dropExpectedAt: '',
      walmartSkipMonitoring: true,
    });
    await new Promise((r) => setTimeout(r, 800));
    // Reload cart tab during live poll — re-init must re-detect missing checkout without sacred lock.
    await page.reload({ waitUntil: 'domcontentloaded' });
    await new Promise((r) => setTimeout(r, 9500));
    const afterReload = await sendBg(popup, { type: 'GET_MONITOR_STATUS' });
    const reloadInQueue = afterReload?.inQueueUrls || [];
    assert.equal(
      reloadInQueue.length,
      0,
      `FIX-3 WM-6: cart reload during live poll must not arm inQueueUrls on ${normMonitorUrl}, got ${JSON.stringify(reloadInQueue)}`
    );
    assert.ok(
      logs.filter((l) => l.includes('Checkout button not found')).length >= 2,
      `FIX-3 WM-6: cart reload must re-trigger checkout-missing on ${pageUrl}, got: ${logs.slice(-10).join(' | ') || '(none)'}`
    );
    const navFailTypes = ['WALMART_NAV_FAILED', 'NAV_FAILED', 'WALMART_NAV_FAILED', 'NAV_FAILED'];
    for (let i = 0; i < navFailTypes.length; i++) {
      await sendBg(popup, { type: navFailTypes[i], url: monitorUrl });
      await new Promise((r) => setTimeout(r, 650));
      const cycle = await sendBg(popup, { type: 'GET_MONITOR_STATUS' });
      const cycleInQueue = cycle?.inQueueUrls || [];
      const cycleNavLock = cycle?.navigationLock || [];
      assert.equal(
        cycleInQueue.length,
        0,
        `FIX-3 WM-6: cart live poll cycle ${i + 1} must not arm inQueueUrls on ${normMonitorUrl} after ${navFailTypes[i]}, got inQueueUrls=${JSON.stringify(cycleInQueue)}`
      );
      if (cycleNavLock.some((u) => normalizeProductUrl(u) === normMonitorUrl)) {
        assert.ok(
          !cycleInQueue.some((u) => normalizeProductUrl(u) === normMonitorUrl),
          `FIX-3 WM-6: cart live poll cycle ${i + 1} navigationLock alone must not imply sacred lock on ${normMonitorUrl} after ${navFailTypes[i]}`
        );
      }
    }
    await new Promise((r) => setTimeout(r, 2500));
    const afterPollWait = await sendBg(popup, { type: 'GET_MONITOR_STATUS' });
    const liveInQueue = afterPollWait?.inQueueUrls || [];
    const liveNavLock = afterPollWait?.navigationLock || [];
    assert.equal(
      liveInQueue.length,
      0,
      `FIX-3 WM-6: cart live poll must not arm inQueueUrls on ${normMonitorUrl}, got inQueueUrls=${JSON.stringify(liveInQueue)}`
    );
    if (liveNavLock.some((u) => normalizeProductUrl(u) === normMonitorUrl)) {
      assert.ok(
        !liveInQueue.some((u) => normalizeProductUrl(u) === normMonitorUrl),
        `FIX-3 WM-6: cart navigationLock alone must not imply sacred lock on ${normMonitorUrl}`
      );
    }
    await sendBg(popup, { type: 'STOP_MONITOR' });
    await new Promise((r) => setTimeout(r, 300));
  }

  if (invariants.includes('tgt-cart-live-poll-cycle')) {
    const monitorUrl = route.monitorProductPath
      ? `http://${route.host}:${port}${route.monitorProductPath}`
      : pageUrl;
    const normMonitorUrl = normalizeProductUrl(monitorUrl);

    // Live background poll: cart checkout-missing NAV_FAILED must never arm sacred lock.
    await sendBg(popup, {
      type: 'START_MONITOR',
      products: [{ url: monitorUrl, name: `Fixture TGT-4 cart ${route.journey}`, qty: 1 }],
      refreshInterval: 1,
      dropExpectedAt: '',
      walmartSkipMonitoring: true,
    });
    await new Promise((r) => setTimeout(r, 800));
    await page.reload({ waitUntil: 'domcontentloaded' });
    await new Promise((r) => setTimeout(r, 9500));
    const afterReload = await sendBg(popup, { type: 'GET_MONITOR_STATUS' });
    const reloadInQueue = afterReload?.inQueueUrls || [];
    assert.equal(
      reloadInQueue.length,
      0,
      `FIX-3 TGT-4: cart reload during live poll must not arm inQueueUrls on ${normMonitorUrl}, got ${JSON.stringify(reloadInQueue)}`
    );
    assert.ok(
      logs.filter((l) => l.includes('Checkout button not found')).length >= 2,
      `FIX-3 TGT-4: cart reload must re-trigger checkout-missing on ${pageUrl}, got: ${logs.slice(-10).join(' | ') || '(none)'}`
    );
    const navFailTypes = ['NAV_FAILED', 'NAV_FAILED'];
    for (let i = 0; i < navFailTypes.length; i++) {
      await sendBg(popup, { type: navFailTypes[i], url: monitorUrl });
      await new Promise((r) => setTimeout(r, 650));
      const cycle = await sendBg(popup, { type: 'GET_MONITOR_STATUS' });
      const cycleInQueue = cycle?.inQueueUrls || [];
      const cycleNavLock = cycle?.navigationLock || [];
      assert.equal(
        cycleInQueue.length,
        0,
        `FIX-3 TGT-4: cart live poll cycle ${i + 1} must not arm inQueueUrls on ${normMonitorUrl} after ${navFailTypes[i]}, got inQueueUrls=${JSON.stringify(cycleInQueue)}`
      );
      if (cycleNavLock.some((u) => normalizeProductUrl(u) === normMonitorUrl)) {
        assert.ok(
          !cycleInQueue.some((u) => normalizeProductUrl(u) === normMonitorUrl),
          `FIX-3 TGT-4: cart live poll cycle ${i + 1} navigationLock alone must not imply sacred lock on ${normMonitorUrl} after ${navFailTypes[i]}`
        );
      }
    }
    await new Promise((r) => setTimeout(r, 2500));
    const afterPollWait = await sendBg(popup, { type: 'GET_MONITOR_STATUS' });
    const liveInQueue = afterPollWait?.inQueueUrls || [];
    const liveNavLock = afterPollWait?.navigationLock || [];
    assert.equal(
      liveInQueue.length,
      0,
      `FIX-3 TGT-4: cart live poll must not arm inQueueUrls on ${normMonitorUrl}, got inQueueUrls=${JSON.stringify(liveInQueue)}`
    );
    if (liveNavLock.some((u) => normalizeProductUrl(u) === normMonitorUrl)) {
      assert.ok(
        !liveInQueue.some((u) => normalizeProductUrl(u) === normMonitorUrl),
        `FIX-3 TGT-4: cart navigationLock alone must not imply sacred lock on ${normMonitorUrl}`
      );
    }
    await sendBg(popup, { type: 'STOP_MONITOR' });
    await new Promise((r) => setTimeout(r, 300));
  }

  if (invariants.includes('sc6-cart-live-poll-cycle')) {
    const monitorUrl = route.monitorProductPath
      ? `http://${route.host}:${port}${route.monitorProductPath}`
      : pageUrl;
    const normMonitorUrl = normalizeProductUrl(monitorUrl);

    // Live background poll: cart checkout-missing SAMS_NAV_FAILED must never arm sacred lock.
    await sendBg(popup, {
      type: 'START_MONITOR',
      products: [{ url: monitorUrl, name: `Fixture SC-6 cart ${route.journey}`, qty: 1 }],
      refreshInterval: 1,
      dropExpectedAt: '',
      walmartSkipMonitoring: true,
    });
    await new Promise((r) => setTimeout(r, 800));
    // Reload cart tab during live poll — re-init must re-detect missing checkout without sacred lock.
    await page.reload({ waitUntil: 'domcontentloaded' });
    await new Promise((r) => setTimeout(r, 9500));
    const afterReload = await sendBg(popup, { type: 'GET_MONITOR_STATUS' });
    const reloadInQueue = afterReload?.inQueueUrls || [];
    assert.equal(
      reloadInQueue.length,
      0,
      `FIX-3 SC-6: cart reload during live poll must not arm inQueueUrls on ${normMonitorUrl}, got ${JSON.stringify(reloadInQueue)}`
    );
    assert.ok(
      logs.filter((l) => l.includes('Checkout button not found')).length >= 2,
      `FIX-3 SC-6: cart reload must re-trigger checkout-missing on ${pageUrl}, got: ${logs.slice(-10).join(' | ') || '(none)'}`
    );
    const navFailTypes = ['SAMS_NAV_FAILED', 'NAV_FAILED', 'SAMS_NAV_FAILED', 'NAV_FAILED'];
    for (let i = 0; i < navFailTypes.length; i++) {
      await sendBg(popup, { type: navFailTypes[i], url: monitorUrl });
      await new Promise((r) => setTimeout(r, 650));
      const cycle = await sendBg(popup, { type: 'GET_MONITOR_STATUS' });
      const cycleInQueue = cycle?.inQueueUrls || [];
      const cycleNavLock = cycle?.navigationLock || [];
      assert.equal(
        cycleInQueue.length,
        0,
        `FIX-3 SC-6: cart live poll cycle ${i + 1} must not arm inQueueUrls on ${normMonitorUrl} after ${navFailTypes[i]}, got inQueueUrls=${JSON.stringify(cycleInQueue)}`
      );
      if (cycleNavLock.some((u) => normalizeProductUrl(u) === normMonitorUrl)) {
        assert.ok(
          !cycleInQueue.some((u) => normalizeProductUrl(u) === normMonitorUrl),
          `FIX-3 SC-6: cart live poll cycle ${i + 1} navigationLock alone must not imply sacred lock on ${normMonitorUrl} after ${navFailTypes[i]}`
        );
      }
    }
    await new Promise((r) => setTimeout(r, 2500));
    const afterPollWait = await sendBg(popup, { type: 'GET_MONITOR_STATUS' });
    const liveInQueue = afterPollWait?.inQueueUrls || [];
    const liveNavLock = afterPollWait?.navigationLock || [];
    assert.equal(
      liveInQueue.length,
      0,
      `FIX-3 SC-6: cart live poll must not arm inQueueUrls on ${normMonitorUrl}, got inQueueUrls=${JSON.stringify(liveInQueue)}`
    );
    if (liveNavLock.some((u) => normalizeProductUrl(u) === normMonitorUrl)) {
      assert.ok(
        !liveInQueue.some((u) => normalizeProductUrl(u) === normMonitorUrl),
        `FIX-3 SC-6: cart navigationLock alone must not imply sacred lock on ${normMonitorUrl}`
      );
    }
    await sendBg(popup, { type: 'STOP_MONITOR' });
    await new Promise((r) => setTimeout(r, 300));
  }

  if (invariants.includes('sc2-cart-live-poll-cycle')) {
    const monitorUrl = route.monitorProductPath
      ? `http://${route.host}:${port}${route.monitorProductPath}`
      : pageUrl;
    const normMonitorUrl = normalizeProductUrl(monitorUrl);

    // Live background poll: FCFS cart happy path must never arm sacred lock during reload + signals.
    await sendBg(popup, {
      type: 'START_MONITOR',
      products: [{ url: monitorUrl, name: `Fixture SC-2 cart ${route.journey}`, qty: 1 }],
      refreshInterval: 1,
      dropExpectedAt: '',
      walmartSkipMonitoring: true,
    });
    await new Promise((r) => setTimeout(r, 800));
    await page.reload({ waitUntil: 'domcontentloaded' });
    await new Promise((r) => setTimeout(r, 2000));
    const afterReload = await sendBg(popup, { type: 'GET_MONITOR_STATUS' });
    const reloadInQueue = afterReload?.inQueueUrls || [];
    assert.equal(
      reloadInQueue.length,
      0,
      `FIX-3 SC-2: cart reload during live poll must not arm inQueueUrls on ${normMonitorUrl}, got ${JSON.stringify(reloadInQueue)}`
    );
    assert.ok(
      logs.filter((l) => l.includes('Clicking checkout button')).length >= 2,
      `FIX-3 SC-2: cart reload must re-trigger checkout click on ${pageUrl}, got: ${logs.slice(-10).join(' | ') || '(none)'}`
    );
    const liveSignalTypes = ['SAMS_NAV_FAILED', 'ATC_SUCCESS', 'SAMS_NAV_FAILED', 'ATC_SUCCESS'];
    for (let i = 0; i < liveSignalTypes.length; i++) {
      if (liveSignalTypes[i] === 'ATC_SUCCESS') {
        await sendBgFireAndForget(popup, { type: 'ATC_SUCCESS', url: monitorUrl });
      } else {
        await sendBg(popup, { type: liveSignalTypes[i], url: monitorUrl });
      }
      await new Promise((r) => setTimeout(r, 650));
      const cycle = await sendBg(popup, { type: 'GET_MONITOR_STATUS' });
      const cycleInQueue = cycle?.inQueueUrls || [];
      const cycleNavLock = cycle?.navigationLock || [];
      assert.equal(
        cycleInQueue.length,
        0,
        `FIX-3 SC-2: cart live poll cycle ${i + 1} must not arm inQueueUrls on ${normMonitorUrl} after ${liveSignalTypes[i]}, got inQueueUrls=${JSON.stringify(cycleInQueue)}`
      );
      if (cycleNavLock.some((u) => normalizeProductUrl(u) === normMonitorUrl)) {
        assert.ok(
          !cycleInQueue.some((u) => normalizeProductUrl(u) === normMonitorUrl),
          `FIX-3 SC-2: cart live poll cycle ${i + 1} navigationLock alone must not imply sacred lock on ${normMonitorUrl} after ${liveSignalTypes[i]}`
        );
      }
    }
    await new Promise((r) => setTimeout(r, 2500));
    const afterPollWait = await sendBg(popup, { type: 'GET_MONITOR_STATUS' });
    const liveInQueue = afterPollWait?.inQueueUrls || [];
    const liveNavLock = afterPollWait?.navigationLock || [];
    assert.equal(
      liveInQueue.length,
      0,
      `FIX-3 SC-2: cart live poll must not arm inQueueUrls on ${normMonitorUrl}, got inQueueUrls=${JSON.stringify(liveInQueue)}`
    );
    if (liveNavLock.some((u) => normalizeProductUrl(u) === normMonitorUrl)) {
      assert.ok(
        !liveInQueue.some((u) => normalizeProductUrl(u) === normMonitorUrl),
        `FIX-3 SC-2: cart navigationLock alone must not imply sacred lock on ${normMonitorUrl}`
      );
    }
    await sendBg(popup, { type: 'STOP_MONITOR' });
    await new Promise((r) => setTimeout(r, 300));
  }

  if (invariants.includes('nav-failed-releases-lock')) {
    const releasingLog =
      logs.some((l) => l.includes('releasing navigation lock')) ||
      (invariants.includes('px-timeout-nav-failed') &&
        logs.some((l) => l.includes('PX page still showing') && l.includes('releasing nav lock'))) ||
      (invariants.includes('wm6-price-guard-timeout') &&
        logs.some((l) => l.includes('Price guard wait timed out'))) ||
      (invariants.includes('wm6-checkout-spa-timeout') &&
        logs.some((l) => l.includes('releasing sacred lock for poll recovery')));
    assert.ok(
      releasingLog,
      `FIX-3 ${route.journey}: expected NAV_FAILED release log on ${pageUrl}, got: ${logs.slice(0, 10).join(' | ') || '(none)'}`
    );
    const after = await sendBg(popup, { type: 'GET_MONITOR_STATUS' });
    const afterInQueue = after?.inQueueUrls || [];
    const afterNavLock = after?.navigationLock || [];
    assert.equal(
      afterInQueue.length,
      0,
      `FIX-3 ${route.journey}: NAV_FAILED must not arm inQueueUrls on ${pageUrl}, got ${JSON.stringify(afterInQueue)}`
    );
    assert.ok(
      !afterNavLock.some((u) => normalizeProductUrl(u) === normPageUrl),
      `FIX-3 ${route.journey}: NAV_FAILED must clear navigationLock for ${normPageUrl}, got ${JSON.stringify(afterNavLock)}`
    );

    // SC-4 / SC-6 / WM-2 / WM-6: repeated NAV_FAILED cycles must never arm sacred lock.
    if (
      invariants.includes('sc6-repeated-nav-failed') ||
      invariants.includes('sc2-repeated-nav-failed') ||
      invariants.includes('wm2-repeated-nav-failed') ||
      invariants.includes('wm6-repeated-nav-failed') ||
      invariants.includes('sc4-repeated-nav-failed') ||
      invariants.includes('tgt-repeated-nav-failed')
    ) {
      const repeatedNavUrl = route.monitorProductPath
        ? `http://${route.host}:${port}${route.monitorProductPath}`
        : pageUrl;
      const normRepeatedNavUrl = normalizeProductUrl(repeatedNavUrl);
      for (let i = 0; i < 2; i++) {
        await sendBg(popup, { type: 'NAV_FAILED', url: repeatedNavUrl });
        const cycle = await sendBg(popup, { type: 'GET_MONITOR_STATUS' });
        const cycleInQueue = cycle?.inQueueUrls || [];
        const cycleNavLock = cycle?.navigationLock || [];
        assert.equal(
          cycleInQueue.length,
          0,
          `FIX-3 ${route.journey}: repeated NAV_FAILED cycle ${i + 2} must not arm inQueueUrls on ${pageUrl}, got ${JSON.stringify(cycleInQueue)}`
        );
        assert.ok(
          !cycleNavLock.some((u) => normalizeProductUrl(u) === normRepeatedNavUrl),
          `FIX-3 ${route.journey}: repeated NAV_FAILED cycle ${i + 2} must clear navigationLock for ${normRepeatedNavUrl}, got ${JSON.stringify(cycleNavLock)}`
        );
      }
    }
  }

  // TGT-1/TGT-4: repeated NAV_FAILED keyed on monitor productUrl (routes without timeout release log).
  if (
    invariants.includes('tgt-repeated-nav-failed') &&
    !invariants.includes('nav-failed-releases-lock')
  ) {
    const repeatedNavUrl = route.monitorProductPath
      ? `http://${route.host}:${port}${route.monitorProductPath}`
      : pageUrl;
    const normRepeatedNavUrl = normalizeProductUrl(repeatedNavUrl);
    const normTabUrl = normalizeProductUrl(pageUrl);
    if (route.monitorProductPath && normRepeatedNavUrl !== normTabUrl) {
      assert.notEqual(
        normRepeatedNavUrl,
        normTabUrl,
        `FIX-3 ${route.journey}: tgt-repeated-nav-failed cross-page must key monitor productUrl, not tab URL (${normTabUrl})`
      );
    }
    for (let i = 0; i < 2; i++) {
      await sendBg(popup, { type: 'NAV_FAILED', url: repeatedNavUrl });
      const cycle = await sendBg(popup, { type: 'GET_MONITOR_STATUS' });
      const cycleInQueue = cycle?.inQueueUrls || [];
      const cycleNavLock = cycle?.navigationLock || [];
      assert.equal(
        cycleInQueue.length,
        0,
        `FIX-3 ${route.journey}: tgt-repeated-nav-failed cycle ${i + 1} must not arm inQueueUrls on ${pageUrl}, got ${JSON.stringify(cycleInQueue)}`
      );
      assert.ok(
        !cycleNavLock.some((u) => normalizeProductUrl(u) === normRepeatedNavUrl),
        `FIX-3 ${route.journey}: tgt-repeated-nav-failed cycle ${i + 1} must clear navigationLock for ${normRepeatedNavUrl}, got ${JSON.stringify(cycleNavLock)}`
      );
    }
  }

  // WM-6: product page with no ATC element must emit NAV_FAILED (not sacred lock).
  if (invariants.includes('wm6-missing-atc-element')) {
    assert.ok(
      logs.some((l) => l.includes('ATC button not found or disabled')),
      `FIX-3 WM-6: missing ATC element must time out to NAV_FAILED on ${pageUrl}, got: ${logs.slice(0, 10).join(' | ') || '(none)'}`
    );
    assert.ok(
      !logs.some((l) => l.includes('Clicking ATC button')),
      `FIX-3 WM-6: missing ATC element must not click on ${pageUrl}`
    );
    assert.ok(
      !logs.some((l) => l.includes('Product-page queue detected')),
      `FIX-3 WM-6: missing ATC element must not enter product-page queue wait on ${pageUrl}`
    );
  }

  // TGT-1: product page with no ATC element must emit NAV_FAILED (not sacred lock).
  if (invariants.includes('tgt-missing-atc-element')) {
    assert.ok(
      logs.some((l) => l.includes('ATC button not found or disabled')),
      `FIX-3 TGT-1: missing ATC element must time out to NAV_FAILED on ${pageUrl}, got: ${logs.slice(0, 10).join(' | ') || '(none)'}`
    );
    assert.ok(
      !logs.some((l) => l.includes('[TCH] clicking ATC')),
      `FIX-3 TGT-1: missing ATC element must not click on ${pageUrl}`
    );
    assert.ok(
      !logs.some((l) => l.includes('passive polling for')),
      `FIX-3 TGT-1: missing ATC element must not enter passive stock poll on ${pageUrl}`
    );
  }

  // SC-6: invisible enabled ATC must emit NAV_FAILED (not sacred lock).
  if (invariants.includes('sc6-invisible-atc')) {
    assert.ok(
      logs.some((l) => l.includes('ATC button not found or disabled')),
      `FIX-3 SC-6: invisible ATC must time out to NAV_FAILED on ${pageUrl}, got: ${logs.slice(0, 10).join(' | ') || '(none)'}`
    );
    assert.ok(
      !logs.some((l) => l.includes('Clicking ATC button')),
      `FIX-3 SC-6: invisible ATC must not click on ${pageUrl}`
    );
  }

  // SC-3: disabled ATC is FCFS restock wait — SAMS_NAV_FAILED, not Walmart queue.
  if (invariants.includes('sc3-disabled-atc')) {
    assert.ok(
      logs.some((l) => l.includes('FCFS restock wait')),
      `FIX-3 SC-3: disabled ATC must log FCFS restock wait on ${pageUrl}, got: ${logs.slice(0, 10).join(' | ') || '(none)'}`
    );
    assert.ok(
      logs.some((l) => l.includes('ATC button not found or disabled')),
      `FIX-3 SC-3: disabled ATC must time out to NAV_FAILED on ${pageUrl}, got: ${logs.slice(0, 10).join(' | ') || '(none)'}`
    );
    assert.ok(
      !logs.some((l) => l.includes('Clicking ATC button')),
      `FIX-3 SC-3: disabled ATC must not click on ${pageUrl}`
    );
    assert.ok(
      !logs.some((l) => l.includes('WALMART_IN_QUEUE')),
      `FIX-3 SC-3: disabled ATC must not enter Walmart queue semantics on ${pageUrl}`
    );
  }

  // SC-5: repeated ATC_SUCCESS cycles must never arm sacred lock (FCFS race).
  if (invariants.includes('sc5-repeated-atc-success')) {
    if (!invariants.includes('sc6-repeated-nav-failed')) {
      assert.ok(
        logs.some((l) => l.includes('Clicking ATC button')),
        `FIX-3 SC-5: expected FCFS ATC click on ${pageUrl}, got: ${logs.slice(0, 10).join(' | ') || '(none)'}`
      );
    }
    for (let i = 0; i < 3; i++) {
      await sendBgFireAndForget(popup, { type: 'ATC_SUCCESS', url: pageUrl });
      const cycle = await sendBg(popup, { type: 'GET_MONITOR_STATUS' });
      const cycleInQueue = cycle?.inQueueUrls || [];
      const cycleNavLock = cycle?.navigationLock || [];
      assert.equal(
        cycleInQueue.length,
        0,
        `FIX-3 SC-5: repeated ATC_SUCCESS cycle ${i + 1} must not arm inQueueUrls on ${pageUrl}, got ${JSON.stringify(cycleInQueue)}`
      );
      assert.ok(
        !cycleNavLock.some((u) => normalizeProductUrl(u) === normPageUrl),
        `FIX-3 SC-5: ATC_SUCCESS cycle ${i + 1} must clear navigationLock for ${normPageUrl}, got ${JSON.stringify(cycleNavLock)}`
      );
    }
  }

  if (invariants.includes('wm5-sacred-survives-nav-failed')) {
    const lockUrl = route.sacredLockProductPath
      ? `http://${route.host}:${port}${route.sacredLockProductPath}`
      : pageUrl;
    const normLockUrl = normalizeProductUrl(lockUrl);
    const navFailTypes = ['WALMART_NAV_FAILED', 'NAV_FAILED', 'WALMART_NAV_FAILED', 'NAV_FAILED'];
    for (let i = 0; i < navFailTypes.length; i++) {
      await sendBg(popup, { type: navFailTypes[i], url: pageUrl });
      const after = await sendBg(popup, { type: 'GET_MONITOR_STATUS' });
      const afterInQueue = after?.inQueueUrls || [];
      const afterNavLock = after?.navigationLock || [];
      assert.ok(
        afterInQueue.some((u) => normalizeProductUrl(u) === normLockUrl),
        `FIX-3 WM-5: sacred lock must survive ${navFailTypes[i]} cycle ${i + 1} on ${normLockUrl}, got inQueueUrls=${JSON.stringify(afterInQueue)}`
      );
      assert.ok(
        !afterNavLock.some((u) => normalizeProductUrl(u) === normLockUrl),
        `FIX-3 WM-5: ${navFailTypes[i]} cycle ${i + 1} must clear navigationLock on ${normLockUrl}, got ${JSON.stringify(afterNavLock)}`
      );
    }

    const pollSkipStatus = await sendBg(popup, { type: 'GET_MONITOR_STATUS' });
    const pollInQ = new Set(pollSkipStatus?.inQueueUrls || []);
    const pollNavL = new Set(pollSkipStatus?.navigationLock || []);
    assert.equal(
      pollWouldSkipNavigation(normLockUrl, pollInQ, pollNavL),
      true,
      `FIX-3 WM-5: poll must skip navigate while sacred lock holds on ${normLockUrl}`
    );
  }

  if (invariants.includes('wm5-live-poll-cycle')) {
    const lockUrl = route.sacredLockProductPath
      ? `http://${route.host}:${port}${route.sacredLockProductPath}`
      : pageUrl;
    const normLockUrl = normalizeProductUrl(lockUrl);

    // Live background poll: sacred lock must survive real poll cycles without re-arming navigationLock.
    await sendBg(popup, {
      type: 'START_MONITOR',
      products: [{ url: lockUrl, name: `Fixture WM-5 ${route.journey}`, qty: 1 }],
      refreshInterval: 1,
      dropExpectedAt: '',
      walmartSkipMonitoring: true,
    });
    await sendBg(popup, { type: 'WALMART_IN_QUEUE', url: lockUrl });
    const shouldReloadDuringPoll =
      !route.sacredLockProductPath ||
      route.path.includes('/qp/') ||
      route.path === '/checkout' ||
      route.path.startsWith('/checkout/');
    if (shouldReloadDuringPoll) {
      await new Promise((r) => setTimeout(r, 800));
      // Reload sacred-lock tab during live poll — content script must re-arm lock (WM-5).
      await page.reload({ waitUntil: 'domcontentloaded' });
      await new Promise((r) => setTimeout(r, 2000));
      const afterReload = await sendBg(popup, { type: 'GET_MONITOR_STATUS' });
      const reloadInQueue = afterReload?.inQueueUrls || [];
      assert.ok(
        reloadInQueue.some((u) => normalizeProductUrl(u) === normLockUrl),
        `FIX-3 WM-5: sacred lock must survive page reload during live poll on ${normLockUrl}, got inQueueUrls=${JSON.stringify(reloadInQueue)}`
      );
      assert.equal(
        pollWouldSkipNavigation(normLockUrl, new Set(reloadInQueue), new Set(afterReload?.navigationLock || [])),
        true,
        `FIX-3 WM-5: poll must skip navigate after reload while sacred lock holds on ${normLockUrl}`
      );
      if (route.path.includes('/qp/')) {
        assert.ok(
          logs.filter((l) => l.includes('/qp waiting room detected')).length >= 2,
          `FIX-3 WM-5: /qp reload must re-detect waiting room on ${pageUrl}, got: ${logs.slice(-8).join(' | ') || '(none)'}`
        );
      } else if (route.path.includes('checkout')) {
        assert.ok(
          logs.filter((l) => l.includes('Queue detected')).length >= 2,
          `FIX-3 WM-5: checkout reload must re-detect queue on ${pageUrl}, got: ${logs.slice(-8).join(' | ') || '(none)'}`
        );
      } else {
        assert.ok(
          logs.filter((l) => l.includes('Product-page queue detected')).length >= 2,
          `FIX-3 WM-5: product-page reload must re-detect queue on ${pageUrl}, got: ${logs.slice(-8).join(' | ') || '(none)'}`
        );
      }
    }
    // Repeated NAV_FAILED during live poll — sacred lock must survive (WM-5 error path).
    const navFailTypes = ['WALMART_NAV_FAILED', 'NAV_FAILED', 'WALMART_NAV_FAILED', 'NAV_FAILED'];
    for (let i = 0; i < navFailTypes.length; i++) {
      await sendBg(popup, { type: navFailTypes[i], url: lockUrl });
      await new Promise((r) => setTimeout(r, 650));
      const cycle = await sendBg(popup, { type: 'GET_MONITOR_STATUS' });
      const cycleInQueue = cycle?.inQueueUrls || [];
      const cycleNavLock = cycle?.navigationLock || [];
      assert.ok(
        cycleInQueue.some((u) => normalizeProductUrl(u) === normLockUrl),
        `FIX-3 WM-5: live poll cycle ${i + 1} must preserve sacred lock on ${normLockUrl} after ${navFailTypes[i]}, got inQueueUrls=${JSON.stringify(cycleInQueue)}`
      );
      assert.ok(
        !cycleNavLock.some((u) => normalizeProductUrl(u) === normLockUrl),
        `FIX-3 WM-5: live poll cycle ${i + 1} must not re-arm navigationLock on ${normLockUrl} after ${navFailTypes[i]}, got ${JSON.stringify(cycleNavLock)}`
      );
    }
    await new Promise((r) => setTimeout(r, 2500));
    const afterPollWait = await sendBg(popup, { type: 'GET_MONITOR_STATUS' });
    const liveInQueue = afterPollWait?.inQueueUrls || [];
    const liveNavLock = afterPollWait?.navigationLock || [];
    assert.ok(
      liveInQueue.some((u) => normalizeProductUrl(u) === normLockUrl),
      `FIX-3 WM-5: live poll must preserve sacred lock on ${normLockUrl}, got inQueueUrls=${JSON.stringify(liveInQueue)}`
    );
    assert.ok(
      !liveNavLock.some((u) => normalizeProductUrl(u) === normLockUrl),
      `FIX-3 WM-5: live poll must not re-arm navigationLock while sacred lock holds on ${normLockUrl}, got ${JSON.stringify(liveNavLock)}`
    );
    assert.equal(
      pollWouldSkipNavigation(normLockUrl, new Set(liveInQueue), new Set(liveNavLock)),
      true,
      `FIX-3 WM-5: live poll cycle must skip navigate while sacred lock holds on ${normLockUrl}`
    );
    await sendBg(popup, { type: 'STOP_MONITOR' });
    await new Promise((r) => setTimeout(r, 300));
  }

  if (invariants.includes('wm6-live-poll-cycle')) {
    const monitorUrl = route.monitorProductPath
      ? `http://${route.host}:${port}${route.monitorProductPath}`
      : route.sacredLockProductPath
        ? `http://${route.host}:${port}${route.sacredLockProductPath}`
        : pageUrl;
    const normMonitorUrl = normalizeProductUrl(monitorUrl);
    const pollWaitMs =
      route.pxTimeoutMs > 0
        ? route.pxTimeoutMs
        : route.priceGuardTimeoutMs > 0
          ? route.priceGuardTimeoutMs
          : route.checkoutTimeoutMs > 0
            ? route.checkoutTimeoutMs
            : route.atcWaitMs > 0
              ? route.atcWaitMs
              : 2000;
    const isPriceGuard = invariants.includes('wm6-price-guard-timeout');
    const isCheckoutSpa = invariants.includes('wm6-checkout-spa-timeout');
    const pathLabel = isPriceGuard
      ? 'price-guard'
      : isCheckoutSpa
        ? 'checkout SPA'
        : 'PX';

    // Live background poll: WM-6 error-path NAV_FAILED must never arm sacred lock during real poll cycles.
    await sendBg(popup, {
      type: 'START_MONITOR',
      products: [{ url: monitorUrl, name: `Fixture WM-6 ${route.journey}`, qty: 1 }],
      refreshInterval: 1,
      dropExpectedAt: '',
      walmartSkipMonitoring: true,
    });
    if (isPriceGuard || isCheckoutSpa) {
      await new Promise((r) => setTimeout(r, 800));
      await page.reload({ waitUntil: 'domcontentloaded' });
      const reloadWaitMs =
        (isCheckoutSpa ? route.checkoutTimeoutMs : route.priceGuardTimeoutMs) + 900;
      await new Promise((r) => setTimeout(r, reloadWaitMs));
      const afterReload = await sendBg(popup, { type: 'GET_MONITOR_STATUS' });
      const reloadInQueue = afterReload?.inQueueUrls || [];
      assert.equal(
        reloadInQueue.length,
        0,
        `FIX-3 WM-6: ${pathLabel} reload during live poll must not arm inQueueUrls on ${normMonitorUrl}, got ${JSON.stringify(reloadInQueue)}`
      );
      if (isPriceGuard) {
        assert.ok(
          logs.filter((l) => l.includes('Price guard') && l.includes('no sacred lock')).length >= 2,
          `FIX-3 WM-6: price-guard reload must re-trigger no-sacred-lock wait on ${pageUrl}, got: ${logs.slice(-10).join(' | ') || '(none)'}`
        );
      } else {
        assert.ok(
          logs.filter((l) => l.includes('wmHandleCheckout timed out')).length >= 2,
          `FIX-3 WM-6: checkout SPA reload must re-trigger timeout on ${pageUrl}, got: ${logs.slice(-10).join(' | ') || '(none)'}`
        );
      }
    }
    const navFailTypes = ['WALMART_NAV_FAILED', 'NAV_FAILED', 'WALMART_NAV_FAILED', 'NAV_FAILED'];
    for (let i = 0; i < navFailTypes.length; i++) {
      await sendBg(popup, { type: navFailTypes[i], url: monitorUrl });
      await new Promise((r) => setTimeout(r, 650));
      const cycle = await sendBg(popup, { type: 'GET_MONITOR_STATUS' });
      const cycleInQueue = cycle?.inQueueUrls || [];
      const cycleNavLock = cycle?.navigationLock || [];
      assert.equal(
        cycleInQueue.length,
        0,
        `FIX-3 WM-6: live poll cycle ${i + 1} must not arm inQueueUrls on ${pathLabel} ${normMonitorUrl} after ${navFailTypes[i]}, got inQueueUrls=${JSON.stringify(cycleInQueue)}`
      );
      if (cycleNavLock.some((u) => normalizeProductUrl(u) === normMonitorUrl)) {
        assert.ok(
          !cycleInQueue.some((u) => normalizeProductUrl(u) === normMonitorUrl),
          `FIX-3 WM-6: live poll cycle ${i + 1} navigationLock alone must not imply sacred lock on ${pathLabel} ${normMonitorUrl} after ${navFailTypes[i]}`
        );
      }
    }
    await new Promise((r) => setTimeout(r, pollWaitMs + 2500));
    const afterPollWait = await sendBg(popup, { type: 'GET_MONITOR_STATUS' });
    const liveInQueue = afterPollWait?.inQueueUrls || [];
    const liveNavLock = afterPollWait?.navigationLock || [];
    assert.equal(
      liveInQueue.length,
      0,
      `FIX-3 WM-6: live poll must not arm inQueueUrls on ${pathLabel} ${normMonitorUrl}, got inQueueUrls=${JSON.stringify(liveInQueue)}`
    );
    if (liveNavLock.some((u) => normalizeProductUrl(u) === normMonitorUrl)) {
      assert.ok(
        !liveInQueue.some((u) => normalizeProductUrl(u) === normMonitorUrl),
        `FIX-3 WM-6: navigationLock alone must not imply sacred lock on ${pathLabel} ${normMonitorUrl}`
      );
    }
    await sendBg(popup, { type: 'STOP_MONITOR' });
    await new Promise((r) => setTimeout(r, 300));
  }

  if (invariants.includes('sc6-checkout-spa-live-poll-cycle')) {
    const monitorUrl = route.monitorProductPath
      ? `http://${route.host}:${port}${route.monitorProductPath}`
      : pageUrl;
    const normMonitorUrl = normalizeProductUrl(monitorUrl);
    const pollWaitMs = route.checkoutTimeoutMs > 0 ? route.checkoutTimeoutMs : 2000;

    // Live background poll: SC-6 checkout SPA timeout must never arm sacred lock during real poll cycles.
    await sendBg(popup, {
      type: 'START_MONITOR',
      products: [{ url: monitorUrl, name: `Fixture SC-6 ${route.journey}`, qty: 1 }],
      refreshInterval: 1,
      dropExpectedAt: '',
      walmartSkipMonitoring: true,
    });
    await new Promise((r) => setTimeout(r, 800));
    await page.reload({ waitUntil: 'domcontentloaded' });
    await new Promise((r) => setTimeout(r, route.checkoutTimeoutMs + 900));
    const afterReload = await sendBg(popup, { type: 'GET_MONITOR_STATUS' });
    const reloadInQueue = afterReload?.inQueueUrls || [];
    assert.equal(
      reloadInQueue.length,
      0,
      `FIX-3 SC-6: checkout SPA reload during live poll must not arm inQueueUrls on ${normMonitorUrl}, got ${JSON.stringify(reloadInQueue)}`
    );
    assert.ok(
      logs.filter((l) => l.includes('scHandleCheckout timed out')).length >= 2,
      `FIX-3 SC-6: checkout SPA reload must re-trigger timeout on ${pageUrl}, got: ${logs.slice(-10).join(' | ') || '(none)'}`
    );
    const navFailTypes = ['SAMS_NAV_FAILED', 'NAV_FAILED', 'SAMS_NAV_FAILED', 'NAV_FAILED'];
    for (let i = 0; i < navFailTypes.length; i++) {
      await sendBg(popup, { type: navFailTypes[i], url: monitorUrl });
      await new Promise((r) => setTimeout(r, 650));
      const cycle = await sendBg(popup, { type: 'GET_MONITOR_STATUS' });
      const cycleInQueue = cycle?.inQueueUrls || [];
      const cycleNavLock = cycle?.navigationLock || [];
      assert.equal(
        cycleInQueue.length,
        0,
        `FIX-3 SC-6: live poll cycle ${i + 1} must not arm inQueueUrls on checkout SPA ${normMonitorUrl} after ${navFailTypes[i]}, got inQueueUrls=${JSON.stringify(cycleInQueue)}`
      );
      if (cycleNavLock.some((u) => normalizeProductUrl(u) === normMonitorUrl)) {
        assert.ok(
          !cycleInQueue.some((u) => normalizeProductUrl(u) === normMonitorUrl),
          `FIX-3 SC-6: live poll cycle ${i + 1} navigationLock alone must not imply sacred lock on checkout SPA ${normMonitorUrl} after ${navFailTypes[i]}`
        );
      }
    }
    await new Promise((r) => setTimeout(r, pollWaitMs + 2500));
    const afterPollWait = await sendBg(popup, { type: 'GET_MONITOR_STATUS' });
    const liveInQueue = afterPollWait?.inQueueUrls || [];
    const liveNavLock = afterPollWait?.navigationLock || [];
    assert.equal(
      liveInQueue.length,
      0,
      `FIX-3 SC-6: live poll must not arm inQueueUrls on checkout SPA ${normMonitorUrl}, got inQueueUrls=${JSON.stringify(liveInQueue)}`
    );
    if (liveNavLock.some((u) => normalizeProductUrl(u) === normMonitorUrl)) {
      assert.ok(
        !liveInQueue.some((u) => normalizeProductUrl(u) === normMonitorUrl),
        `FIX-3 SC-6: navigationLock alone must not imply sacred lock on checkout SPA ${normMonitorUrl}`
      );
    }
    await sendBg(popup, { type: 'STOP_MONITOR' });
    await new Promise((r) => setTimeout(r, 300));
  }

  if (invariants.includes('sc6-invisible-atc-live-poll-cycle')) {
    const monitorUrl = route.monitorProductPath
      ? `http://${route.host}:${port}${route.monitorProductPath}`
      : pageUrl;
    const normMonitorUrl = normalizeProductUrl(monitorUrl);
    const atcWaitMs = route.atcWaitMs > 0 ? route.atcWaitMs : 750;
    const pollWaitMs = atcWaitMs + 900;

    // Live background poll: invisible ATC wait timeout must never arm sacred lock during real poll cycles.
    await sendBg(popup, {
      type: 'START_MONITOR',
      products: [{ url: monitorUrl, name: `Fixture SC-6 invisible ${route.journey}`, qty: 1 }],
      refreshInterval: 1,
      dropExpectedAt: '',
      walmartSkipMonitoring: true,
    });
    await new Promise((r) => setTimeout(r, 800));
    await page.reload({ waitUntil: 'domcontentloaded' });
    await new Promise((r) => setTimeout(r, pollWaitMs));
    const afterReload = await sendBg(popup, { type: 'GET_MONITOR_STATUS' });
    const reloadInQueue = afterReload?.inQueueUrls || [];
    assert.equal(
      reloadInQueue.length,
      0,
      `FIX-3 SC-6: invisible ATC reload during live poll must not arm inQueueUrls on ${normMonitorUrl}, got ${JSON.stringify(reloadInQueue)}`
    );
    assert.ok(
      logs.filter((l) => l.includes('ATC button not found or disabled')).length >= 2,
      `FIX-3 SC-6: invisible ATC reload must re-trigger wait timeout on ${pageUrl}, got: ${logs.slice(-10).join(' | ') || '(none)'}`
    );
    assert.ok(
      !logs.some((l) => l.includes('Clicking ATC button')),
      `FIX-3 SC-6: invisible ATC live poll must not click on ${pageUrl}`
    );
    const navFailTypes = ['SAMS_NAV_FAILED', 'NAV_FAILED', 'SAMS_NAV_FAILED', 'NAV_FAILED'];
    for (let i = 0; i < navFailTypes.length; i++) {
      await sendBg(popup, { type: navFailTypes[i], url: monitorUrl });
      await new Promise((r) => setTimeout(r, 650));
      const cycle = await sendBg(popup, { type: 'GET_MONITOR_STATUS' });
      const cycleInQueue = cycle?.inQueueUrls || [];
      const cycleNavLock = cycle?.navigationLock || [];
      assert.equal(
        cycleInQueue.length,
        0,
        `FIX-3 SC-6: invisible ATC live poll cycle ${i + 1} must not arm inQueueUrls on ${normMonitorUrl} after ${navFailTypes[i]}, got inQueueUrls=${JSON.stringify(cycleInQueue)}`
      );
      if (cycleNavLock.some((u) => normalizeProductUrl(u) === normMonitorUrl)) {
        assert.ok(
          !cycleInQueue.some((u) => normalizeProductUrl(u) === normMonitorUrl),
          `FIX-3 SC-6: invisible ATC live poll cycle ${i + 1} navigationLock alone must not imply sacred lock on ${normMonitorUrl} after ${navFailTypes[i]}`
        );
      }
    }
    await new Promise((r) => setTimeout(r, pollWaitMs + 500));
    const afterPollWait = await sendBg(popup, { type: 'GET_MONITOR_STATUS' });
    const liveInQueue = afterPollWait?.inQueueUrls || [];
    const liveNavLock = afterPollWait?.navigationLock || [];
    assert.equal(
      liveInQueue.length,
      0,
      `FIX-3 SC-6: invisible ATC live poll must not arm inQueueUrls on ${normMonitorUrl}, got inQueueUrls=${JSON.stringify(liveInQueue)}`
    );
    if (liveNavLock.some((u) => normalizeProductUrl(u) === normMonitorUrl)) {
      assert.ok(
        !liveInQueue.some((u) => normalizeProductUrl(u) === normMonitorUrl),
        `FIX-3 SC-6: invisible ATC navigationLock alone must not imply sacred lock on ${normMonitorUrl}`
      );
    }
    await sendBg(popup, { type: 'STOP_MONITOR' });
    await new Promise((r) => setTimeout(r, 300));
  }

  if (invariants.includes('sc3-disabled-atc-live-poll-cycle')) {
    const monitorUrl = route.monitorProductPath
      ? `http://${route.host}:${port}${route.monitorProductPath}`
      : pageUrl;
    const normMonitorUrl = normalizeProductUrl(monitorUrl);
    const atcWaitMs = route.atcWaitMs > 0 ? route.atcWaitMs : 750;
    const pollWaitMs = atcWaitMs + 900;

    await sendBg(popup, {
      type: 'START_MONITOR',
      products: [{ url: monitorUrl, name: `Fixture SC-3 disabled ${route.journey}`, qty: 1 }],
      refreshInterval: 1,
      dropExpectedAt: '',
      walmartSkipMonitoring: true,
    });
    await new Promise((r) => setTimeout(r, 800));
    await page.reload({ waitUntil: 'domcontentloaded' });
    await new Promise((r) => setTimeout(r, pollWaitMs));
    const afterReload = await sendBg(popup, { type: 'GET_MONITOR_STATUS' });
    const reloadInQueue = afterReload?.inQueueUrls || [];
    assert.equal(
      reloadInQueue.length,
      0,
      `FIX-3 SC-3: disabled ATC reload during live poll must not arm inQueueUrls on ${normMonitorUrl}, got ${JSON.stringify(reloadInQueue)}`
    );
    assert.ok(
      logs.filter((l) => l.includes('FCFS restock wait')).length >= 2,
      `FIX-3 SC-3: disabled ATC reload must re-enter FCFS restock wait on ${pageUrl}, got: ${logs.slice(-10).join(' | ') || '(none)'}`
    );
    assert.ok(
      logs.filter((l) => l.includes('ATC button not found or disabled')).length >= 2,
      `FIX-3 SC-3: disabled ATC reload must re-trigger wait timeout on ${pageUrl}, got: ${logs.slice(-10).join(' | ') || '(none)'}`
    );
    assert.ok(
      !logs.some((l) => l.includes('Clicking ATC button')),
      `FIX-3 SC-3: disabled ATC live poll must not click on ${pageUrl}`
    );
    const liveSignalTypes = ['SAMS_NAV_FAILED', 'ATC_SUCCESS', 'SAMS_NAV_FAILED', 'ATC_SUCCESS'];
    for (let i = 0; i < liveSignalTypes.length; i++) {
      if (liveSignalTypes[i] === 'ATC_SUCCESS') {
        await sendBgFireAndForget(popup, { type: 'ATC_SUCCESS', url: monitorUrl });
      } else {
        await sendBg(popup, { type: liveSignalTypes[i], url: monitorUrl });
      }
      await new Promise((r) => setTimeout(r, 650));
      const cycle = await sendBg(popup, { type: 'GET_MONITOR_STATUS' });
      const cycleInQueue = cycle?.inQueueUrls || [];
      const cycleNavLock = cycle?.navigationLock || [];
      assert.equal(
        cycleInQueue.length,
        0,
        `FIX-3 SC-3: disabled ATC live poll cycle ${i + 1} must not arm inQueueUrls on ${normMonitorUrl} after ${liveSignalTypes[i]}, got inQueueUrls=${JSON.stringify(cycleInQueue)}`
      );
      if (cycleNavLock.some((u) => normalizeProductUrl(u) === normMonitorUrl)) {
        assert.ok(
          !cycleInQueue.some((u) => normalizeProductUrl(u) === normMonitorUrl),
          `FIX-3 SC-3: disabled ATC live poll cycle ${i + 1} navigationLock alone must not imply sacred lock on ${normMonitorUrl} after ${liveSignalTypes[i]}`
        );
      }
    }
    await new Promise((r) => setTimeout(r, pollWaitMs + 500));
    const afterPollWait = await sendBg(popup, { type: 'GET_MONITOR_STATUS' });
    const liveInQueue = afterPollWait?.inQueueUrls || [];
    const liveNavLock = afterPollWait?.navigationLock || [];
    assert.equal(
      liveInQueue.length,
      0,
      `FIX-3 SC-3: disabled ATC live poll must not arm inQueueUrls on ${normMonitorUrl}, got inQueueUrls=${JSON.stringify(liveInQueue)}`
    );
    if (liveNavLock.some((u) => normalizeProductUrl(u) === normMonitorUrl)) {
      assert.ok(
        !liveInQueue.some((u) => normalizeProductUrl(u) === normMonitorUrl),
        `FIX-3 SC-3: disabled ATC navigationLock alone must not imply sacred lock on ${normMonitorUrl}`
      );
    }
    await sendBg(popup, { type: 'STOP_MONITOR' });
    await new Promise((r) => setTimeout(r, 300));
  }

  if (invariants.includes('tgt4-checkout-spa-live-poll-cycle')) {
    const monitorUrl = route.monitorProductPath
      ? `http://${route.host}:${port}${route.monitorProductPath}`
      : pageUrl;
    const normMonitorUrl = normalizeProductUrl(monitorUrl);
    const pollWaitMs = route.checkoutTimeoutMs > 0 ? route.checkoutTimeoutMs : 2000;

    // Live background poll: TGT-4 checkout SPA timeout must never arm sacred lock during real poll cycles.
    await sendBg(popup, {
      type: 'START_MONITOR',
      products: [{ url: monitorUrl, name: `Fixture TGT-4 ${route.journey}`, qty: 1 }],
      refreshInterval: 1,
      dropExpectedAt: '',
      walmartSkipMonitoring: true,
    });
    await new Promise((r) => setTimeout(r, 800));
    await page.reload({ waitUntil: 'domcontentloaded' });
    await new Promise((r) => setTimeout(r, route.checkoutTimeoutMs + 900));
    const afterReload = await sendBg(popup, { type: 'GET_MONITOR_STATUS' });
    const reloadInQueue = afterReload?.inQueueUrls || [];
    assert.equal(
      reloadInQueue.length,
      0,
      `FIX-3 TGT-4: checkout SPA reload during live poll must not arm inQueueUrls on ${normMonitorUrl}, got ${JSON.stringify(reloadInQueue)}`
    );
    assert.ok(
      logs.filter((l) => l.includes('handleCheckoutStall timed out')).length >= 2,
      `FIX-3 TGT-4: checkout SPA reload must re-trigger timeout on ${pageUrl}, got: ${logs.slice(-10).join(' | ') || '(none)'}`
    );
    const navFailTypes = ['NAV_FAILED', 'NAV_FAILED', 'NAV_FAILED', 'NAV_FAILED'];
    for (let i = 0; i < navFailTypes.length; i++) {
      await sendBg(popup, { type: navFailTypes[i], url: monitorUrl });
      await new Promise((r) => setTimeout(r, 650));
      const cycle = await sendBg(popup, { type: 'GET_MONITOR_STATUS' });
      const cycleInQueue = cycle?.inQueueUrls || [];
      const cycleNavLock = cycle?.navigationLock || [];
      assert.equal(
        cycleInQueue.length,
        0,
        `FIX-3 TGT-4: live poll cycle ${i + 1} must not arm inQueueUrls on checkout SPA ${normMonitorUrl} after ${navFailTypes[i]}, got inQueueUrls=${JSON.stringify(cycleInQueue)}`
      );
      if (cycleNavLock.some((u) => normalizeProductUrl(u) === normMonitorUrl)) {
        assert.ok(
          !cycleInQueue.some((u) => normalizeProductUrl(u) === normMonitorUrl),
          `FIX-3 TGT-4: live poll cycle ${i + 1} navigationLock alone must not imply sacred lock on checkout SPA ${normMonitorUrl} after ${navFailTypes[i]}`
        );
      }
    }
    await new Promise((r) => setTimeout(r, pollWaitMs + 2500));
    const afterPollWait = await sendBg(popup, { type: 'GET_MONITOR_STATUS' });
    const liveInQueue = afterPollWait?.inQueueUrls || [];
    const liveNavLock = afterPollWait?.navigationLock || [];
    assert.equal(
      liveInQueue.length,
      0,
      `FIX-3 TGT-4: live poll must not arm inQueueUrls on checkout SPA ${normMonitorUrl}, got inQueueUrls=${JSON.stringify(liveInQueue)}`
    );
    if (liveNavLock.some((u) => normalizeProductUrl(u) === normMonitorUrl)) {
      assert.ok(
        !liveInQueue.some((u) => normalizeProductUrl(u) === normMonitorUrl),
        `FIX-3 TGT-4: navigationLock alone must not imply sacred lock on checkout SPA ${normMonitorUrl}`
      );
    }
    await sendBg(popup, { type: 'STOP_MONITOR' });
    await new Promise((r) => setTimeout(r, 300));
  }

  if (invariants.includes('wm4-live-poll-cycle')) {
    const walmartProbePath =
      route.path.includes('/qp/') ? '/ip/mock-wm4-qp-live/111' : '/ip/mock-wm4-checkout-live/222';
    const walmartProbeUrl = `http://${route.host}:${port}${walmartProbePath}`;
    const normWalmartProbeUrl = normalizeProductUrl(walmartProbeUrl);
    const targetMonitorUrl = `http://www.target.com:${port}/p/mock-product`;

    // Target-only monitor keeps the /qp or /checkout tab unmonitored (no walmart productUrl).
    await sendBg(popup, {
      type: 'START_MONITOR',
      products: [{ url: targetMonitorUrl, name: `Fixture WM-4 ${route.journey}`, qty: 1 }],
      refreshInterval: 1,
      dropExpectedAt: '',
      walmartSkipMonitoring: true,
    });
    await new Promise((r) => setTimeout(r, 800));
    // Reload queue tab during live poll — re-detect must warn and must not arm sacred lock (WM-4).
    await page.reload({ waitUntil: 'domcontentloaded' });
    await new Promise((r) => setTimeout(r, 2000));
    const afterReload = await sendBg(popup, { type: 'GET_MONITOR_STATUS' });
    const reloadInQueue = afterReload?.inQueueUrls || [];
    assert.equal(
      reloadInQueue.length,
      0,
      `FIX-3 WM-4: queue page reload during live poll must not arm inQueueUrls on ${pageUrl}, got ${JSON.stringify(reloadInQueue)}`
    );
    assert.ok(
      !reloadInQueue.some((u) => normalizeProductUrl(u) === normPageUrl),
      `FIX-3 WM-4: queue page URL must not be sacred lock key after reload on ${pageUrl}, got ${JSON.stringify(reloadInQueue)}`
    );
    const queueRedetectLog = route.path.includes('/qp/')
      ? logs.some((l) => l.includes('/qp waiting room detected'))
      : logs.some((l) => l.includes('Queue detected'));
    assert.ok(
      queueRedetectLog,
      `FIX-3 WM-4: queue page reload must re-detect queue on ${pageUrl}, got: ${logs.slice(-8).join(' | ') || '(none)'}`
    );
    // Routes that boot with a Walmart productUrl only warn after Target-only switch + reload.
    const minNoProductUrlWarnings =
      route.sacredLockProductPath || route.monitorProductPath ? 1 : 2;
    assert.ok(
      logs.filter((l) => l.includes('no productUrl in settings')).length >= minNoProductUrlWarnings,
      `FIX-3 WM-4: queue page reload must warn missing productUrl again on ${pageUrl}, got: ${logs.slice(-8).join(' | ') || '(none)'}`
    );
    const navFailTypes = ['WALMART_NAV_FAILED', 'NAV_FAILED', 'WALMART_NAV_FAILED', 'NAV_FAILED'];
    for (let i = 0; i < navFailTypes.length; i++) {
      await sendBg(popup, { type: navFailTypes[i], url: walmartProbeUrl });
      await new Promise((r) => setTimeout(r, 650));
      const cycle = await sendBg(popup, { type: 'GET_MONITOR_STATUS' });
      const cycleInQueue = cycle?.inQueueUrls || [];
      const cycleNavLock = cycle?.navigationLock || [];
      assert.equal(
        cycleInQueue.length,
        0,
        `FIX-3 WM-4: live poll cycle ${i + 1} must not arm inQueueUrls on unmonitored ${pageUrl} after ${navFailTypes[i]}, got inQueueUrls=${JSON.stringify(cycleInQueue)}`
      );
      if (cycleNavLock.some((u) => normalizeProductUrl(u) === normWalmartProbeUrl)) {
        assert.ok(
          !cycleInQueue.some((u) => normalizeProductUrl(u) === normWalmartProbeUrl),
          `FIX-3 WM-4: live poll cycle ${i + 1} navigationLock alone must not imply sacred lock on ${normWalmartProbeUrl} after ${navFailTypes[i]}`
        );
      }
    }
    await new Promise((r) => setTimeout(r, 2500));
    const afterPollWait = await sendBg(popup, { type: 'GET_MONITOR_STATUS' });
    const liveInQueue = afterPollWait?.inQueueUrls || [];
    const liveNavLock = afterPollWait?.navigationLock || [];
    assert.equal(
      liveInQueue.length,
      0,
      `FIX-3 WM-4: live poll must not arm inQueueUrls on unmonitored ${pageUrl}, got inQueueUrls=${JSON.stringify(liveInQueue)}`
    );
    if (liveNavLock.some((u) => normalizeProductUrl(u) === normWalmartProbeUrl)) {
      assert.ok(
        !liveInQueue.some((u) => normalizeProductUrl(u) === normWalmartProbeUrl),
        `FIX-3 WM-4: navigationLock alone must not imply sacred lock on unmonitored ${normWalmartProbeUrl}`
      );
    }
    await sendBg(popup, { type: 'STOP_MONITOR' });
    await new Promise((r) => setTimeout(r, 300));
  }

  if (invariants.includes('mon2-live-poll-cycle')) {
    const walmartProbePath = '/ip/mock-mon2-target-live/333';
    const walmartProbeUrl = `http://www.walmart.com:${port}${walmartProbePath}`;
    const normWalmartProbeUrl = normalizeProductUrl(walmartProbeUrl);
    const normTargetPageUrl = normalizeProductUrl(pageUrl);

    // Walmart-only monitor — Target tab must stay unmonitored (MON-2 retailer filter).
    await sendBg(popup, {
      type: 'START_MONITOR',
      products: [{ url: walmartProbeUrl, name: `Fixture MON-2 ${route.journey}`, qty: 1 }],
      refreshInterval: 1,
      dropExpectedAt: '',
      walmartSkipMonitoring: true,
    });
    await new Promise((r) => setTimeout(r, 800));
    const urlBeforeReload = page.url();
    assert.ok(
      urlBeforeReload.includes('target.com'),
      `FIX-3 MON-2: Target tab must stay on target.com before reload during walmart-only poll on ${pageUrl}, got ${urlBeforeReload}`
    );
    // Reload Target tab during live poll — must re-init without walmart poll hijacking URL.
    await page.reload({ waitUntil: 'domcontentloaded' });
    await new Promise((r) => setTimeout(r, 2000));
    const urlAfterReload = page.url();
    assert.ok(
      urlAfterReload.includes('target.com'),
      `FIX-3 MON-2: Target tab must stay on target.com after reload during walmart-only poll on ${pageUrl}, got ${urlAfterReload}`
    );
    assert.ok(
      normalizeProductUrl(urlAfterReload) === normTargetPageUrl,
      `FIX-3 MON-2: Target tab URL must not change during walmart-only poll on ${pageUrl}, got ${urlAfterReload}`
    );
    const afterReload = await sendBg(popup, { type: 'GET_MONITOR_STATUS' });
    const reloadProducts = afterReload?.products || [];
    const reloadInQueue = afterReload?.inQueueUrls || [];
    assert.ok(
      reloadProducts.length && reloadProducts.every((p) => /walmart\.com/i.test(p.url)),
      `FIX-3 MON-2: walmart-only monitor must send only walmart.com products on ${pageUrl}, got ${JSON.stringify(reloadProducts)}`
    );
    assert.ok(
      !reloadProducts.some((p) => /target\.com/i.test(p.url)),
      `FIX-3 MON-2: target URL must be excluded from walmart-only monitor on ${pageUrl}, got ${JSON.stringify(reloadProducts)}`
    );
    assert.equal(
      reloadInQueue.length,
      0,
      `FIX-3 MON-2: Target page reload during walmart-only poll must not arm inQueueUrls on ${pageUrl}, got ${JSON.stringify(reloadInQueue)}`
    );
    assert.ok(
      !reloadInQueue.some((u) => normalizeProductUrl(u) === normTargetPageUrl),
      `FIX-3 MON-2: Target page URL must not be sacred lock key during walmart-only poll on ${pageUrl}, got ${JSON.stringify(reloadInQueue)}`
    );
    assert.ok(
      logs.filter((l) => l.includes('[TCH] init')).length >= 2,
      `FIX-3 MON-2: Target page reload must re-init content script on ${pageUrl}, got: ${logs.slice(-8).join(' | ') || '(none)'}`
    );
    const navFailTypes = ['WALMART_NAV_FAILED', 'NAV_FAILED', 'WALMART_NAV_FAILED', 'NAV_FAILED'];
    for (let i = 0; i < navFailTypes.length; i++) {
      await sendBg(popup, { type: navFailTypes[i], url: walmartProbeUrl });
      await new Promise((r) => setTimeout(r, 650));
      const cycle = await sendBg(popup, { type: 'GET_MONITOR_STATUS' });
      const cycleProducts = cycle?.products || [];
      const cycleInQueue = cycle?.inQueueUrls || [];
      const cycleNavLock = cycle?.navigationLock || [];
      assert.ok(
        cycleProducts.every((p) => /walmart\.com/i.test(p.url)),
        `FIX-3 MON-2: live poll cycle ${i + 1} must keep walmart-only products on ${pageUrl} after ${navFailTypes[i]}, got ${JSON.stringify(cycleProducts)}`
      );
      assert.equal(
        cycleInQueue.length,
        0,
        `FIX-3 MON-2: live poll cycle ${i + 1} must not arm inQueueUrls on Target ${pageUrl} after ${navFailTypes[i]}, got inQueueUrls=${JSON.stringify(cycleInQueue)}`
      );
      assert.ok(
        !cycleInQueue.some((u) => normalizeProductUrl(u) === normTargetPageUrl),
        `FIX-3 MON-2: live poll cycle ${i + 1} must not sacred-lock Target ${normTargetPageUrl} after ${navFailTypes[i]}`
      );
      if (cycleNavLock.some((u) => normalizeProductUrl(u) === normWalmartProbeUrl)) {
        assert.ok(
          !cycleInQueue.some((u) => normalizeProductUrl(u) === normWalmartProbeUrl),
          `FIX-3 MON-2: live poll cycle ${i + 1} navigationLock alone must not imply sacred lock on ${normWalmartProbeUrl} after ${navFailTypes[i]}`
        );
      }
      const urlDuringCycle = page.url();
      assert.ok(
        urlDuringCycle.includes('target.com'),
        `FIX-3 MON-2: Target tab must stay on target.com during live poll cycle ${i + 1} on ${pageUrl}, got ${urlDuringCycle}`
      );
    }
    await new Promise((r) => setTimeout(r, 2500));
    const afterPollWait = await sendBg(popup, { type: 'GET_MONITOR_STATUS' });
    const liveProducts = afterPollWait?.products || [];
    const liveInQueue = afterPollWait?.inQueueUrls || [];
    const liveNavLock = afterPollWait?.navigationLock || [];
    assert.ok(
      liveProducts.every((p) => /walmart\.com/i.test(p.url)),
      `FIX-3 MON-2: live poll must keep walmart-only products on ${pageUrl}, got ${JSON.stringify(liveProducts)}`
    );
    assert.equal(
      liveInQueue.length,
      0,
      `FIX-3 MON-2: live poll must not arm inQueueUrls on Target ${pageUrl}, got inQueueUrls=${JSON.stringify(liveInQueue)}`
    );
    assert.ok(
      page.url().includes('target.com'),
      `FIX-3 MON-2: Target tab must remain on target.com after live poll on ${pageUrl}, got ${page.url()}`
    );
    if (liveNavLock.some((u) => normalizeProductUrl(u) === normWalmartProbeUrl)) {
      assert.ok(
        !liveInQueue.some((u) => normalizeProductUrl(u) === normWalmartProbeUrl),
        `FIX-3 MON-2: navigationLock alone must not imply sacred lock on ${normWalmartProbeUrl}`
      );
    }
    await sendBg(popup, { type: 'STOP_MONITOR' });
    await new Promise((r) => setTimeout(r, 300));
  }

  if (invariants.includes('mon2-samsclub-live-poll-cycle')) {
    const samsclubProbePath = '/p/mock-mon2-walmart-live/444';
    const samsclubProbeUrl = `http://www.samsclub.com:${port}${samsclubProbePath}`;
    const normSamsclubProbeUrl = normalizeProductUrl(samsclubProbeUrl);
    const normPageUrl = normalizeProductUrl(pageUrl);
    const isTargetPage = /target\.com/i.test(pageUrl);
    const pageHostLabel = isTargetPage ? 'Target' : 'Walmart';
    const pageHostPattern = isTargetPage ? 'target.com' : 'walmart.com';
    const excludedHostPattern = isTargetPage ? 'target.com' : 'walmart.com';
    const initLogMarker = isTargetPage ? '[TCH] init' : '[WMT] init';

    // Sam's-only monitor — cross-retailer tab must stay unmonitored (MON-2 retailer filter).
    await sendBg(popup, {
      type: 'START_MONITOR',
      products: [{ url: samsclubProbeUrl, name: `Fixture MON-2 ${route.journey}`, qty: 1 }],
      refreshInterval: 1,
      dropExpectedAt: '',
      walmartSkipMonitoring: true,
    });
    await new Promise((r) => setTimeout(r, 800));
    const urlBeforeReload = page.url();
    assert.ok(
      urlBeforeReload.includes(pageHostPattern),
      `FIX-3 MON-2: ${pageHostLabel} tab must stay on ${pageHostPattern} before reload during samsclub-only poll on ${pageUrl}, got ${urlBeforeReload}`
    );
    // Reload tab during live poll — must re-init without samsclub poll hijacking URL.
    await page.reload({ waitUntil: 'domcontentloaded' });
    await new Promise((r) => setTimeout(r, 2000));
    const urlAfterReload = page.url();
    assert.ok(
      urlAfterReload.includes(pageHostPattern),
      `FIX-3 MON-2: ${pageHostLabel} tab must stay on ${pageHostPattern} after reload during samsclub-only poll on ${pageUrl}, got ${urlAfterReload}`
    );
    assert.ok(
      normalizeProductUrl(urlAfterReload) === normPageUrl,
      `FIX-3 MON-2: ${pageHostLabel} tab URL must not change during samsclub-only poll on ${pageUrl}, got ${urlAfterReload}`
    );
    const afterReload = await sendBg(popup, { type: 'GET_MONITOR_STATUS' });
    const reloadProducts = afterReload?.products || [];
    const reloadInQueue = afterReload?.inQueueUrls || [];
    assert.ok(
      reloadProducts.length && reloadProducts.every((p) => /samsclub\.com/i.test(p.url)),
      `FIX-3 MON-2: samsclub-only monitor must send only samsclub.com products on ${pageUrl}, got ${JSON.stringify(reloadProducts)}`
    );
    assert.ok(
      !reloadProducts.some((p) => new RegExp(excludedHostPattern, 'i').test(p.url)),
      `FIX-3 MON-2: ${pageHostLabel.toLowerCase()} URL must be excluded from samsclub-only monitor on ${pageUrl}, got ${JSON.stringify(reloadProducts)}`
    );
    assert.equal(
      reloadInQueue.length,
      0,
      `FIX-3 MON-2: ${pageHostLabel} page reload during samsclub-only poll must not arm inQueueUrls on ${pageUrl}, got ${JSON.stringify(reloadInQueue)}`
    );
    assert.ok(
      !reloadInQueue.some((u) => normalizeProductUrl(u) === normPageUrl),
      `FIX-3 MON-2: ${pageHostLabel} page URL must not be sacred lock key during samsclub-only poll on ${pageUrl}, got ${JSON.stringify(reloadInQueue)}`
    );
    assert.ok(
      logs.filter((l) => l.includes(initLogMarker)).length >= 2,
      `FIX-3 MON-2: ${pageHostLabel} page reload must re-init content script on ${pageUrl}, got: ${logs.slice(-8).join(' | ') || '(none)'}`
    );
    const liveSignalTypes = ['NAV_FAILED', 'ATC_SUCCESS', 'NAV_FAILED', 'ATC_SUCCESS'];
    for (let i = 0; i < liveSignalTypes.length; i++) {
      if (liveSignalTypes[i] === 'ATC_SUCCESS') {
        await sendBgFireAndForget(popup, { type: 'ATC_SUCCESS', url: samsclubProbeUrl });
      } else {
        await sendBg(popup, { type: liveSignalTypes[i], url: samsclubProbeUrl });
      }
      await new Promise((r) => setTimeout(r, 650));
      const cycle = await sendBg(popup, { type: 'GET_MONITOR_STATUS' });
      const cycleProducts = cycle?.products || [];
      const cycleInQueue = cycle?.inQueueUrls || [];
      const cycleNavLock = cycle?.navigationLock || [];
      assert.ok(
        cycleProducts.every((p) => /samsclub\.com/i.test(p.url)),
        `FIX-3 MON-2: live poll cycle ${i + 1} must keep samsclub-only products on ${pageUrl} after ${liveSignalTypes[i]}, got ${JSON.stringify(cycleProducts)}`
      );
      assert.equal(
        cycleInQueue.length,
        0,
        `FIX-3 MON-2: live poll cycle ${i + 1} must not arm inQueueUrls on ${pageHostLabel} ${pageUrl} after ${liveSignalTypes[i]}, got inQueueUrls=${JSON.stringify(cycleInQueue)}`
      );
      assert.ok(
        !cycleInQueue.some((u) => normalizeProductUrl(u) === normPageUrl),
        `FIX-3 MON-2: live poll cycle ${i + 1} must not sacred-lock ${pageHostLabel} ${normPageUrl} after ${liveSignalTypes[i]}`
      );
      if (cycleNavLock.some((u) => normalizeProductUrl(u) === normSamsclubProbeUrl)) {
        assert.ok(
          !cycleInQueue.some((u) => normalizeProductUrl(u) === normSamsclubProbeUrl),
          `FIX-3 MON-2: live poll cycle ${i + 1} navigationLock alone must not imply sacred lock on ${normSamsclubProbeUrl} after ${liveSignalTypes[i]}`
        );
      }
      const urlDuringCycle = page.url();
      assert.ok(
        urlDuringCycle.includes(pageHostPattern),
        `FIX-3 MON-2: ${pageHostLabel} tab must stay on ${pageHostPattern} during live poll cycle ${i + 1} on ${pageUrl}, got ${urlDuringCycle}`
      );
    }
    await new Promise((r) => setTimeout(r, 2500));
    const afterPollWait = await sendBg(popup, { type: 'GET_MONITOR_STATUS' });
    const liveProducts = afterPollWait?.products || [];
    const liveInQueue = afterPollWait?.inQueueUrls || [];
    const liveNavLock = afterPollWait?.navigationLock || [];
    assert.ok(
      liveProducts.every((p) => /samsclub\.com/i.test(p.url)),
      `FIX-3 MON-2: live poll must keep samsclub-only products on ${pageUrl}, got ${JSON.stringify(liveProducts)}`
    );
    assert.equal(
      liveInQueue.length,
      0,
      `FIX-3 MON-2: live poll must not arm inQueueUrls on ${pageHostLabel} ${pageUrl}, got inQueueUrls=${JSON.stringify(liveInQueue)}`
    );
    assert.ok(
      page.url().includes(pageHostPattern),
      `FIX-3 MON-2: ${pageHostLabel} tab must remain on ${pageHostPattern} after live poll on ${pageUrl}, got ${page.url()}`
    );
    if (liveNavLock.some((u) => normalizeProductUrl(u) === normSamsclubProbeUrl)) {
      assert.ok(
        !liveInQueue.some((u) => normalizeProductUrl(u) === normSamsclubProbeUrl),
        `FIX-3 MON-2: navigationLock alone must not imply sacred lock on ${normSamsclubProbeUrl}`
      );
    }
    await sendBg(popup, { type: 'STOP_MONITOR' });
    await new Promise((r) => setTimeout(r, 300));
  }

  if (invariants.includes('mon2-walmart-live-poll-cycle')) {
    const walmartProbePath = '/ip/mock-mon2-samsclub-live/666';
    const walmartProbeUrl = `http://www.walmart.com:${port}${walmartProbePath}`;
    const normWalmartProbeUrl = normalizeProductUrl(walmartProbeUrl);
    const normSamsPageUrl = normalizeProductUrl(pageUrl);

    // Walmart-only monitor — Sam's Club tab must stay unmonitored (MON-2 retailer filter).
    await sendBg(popup, {
      type: 'START_MONITOR',
      products: [{ url: walmartProbeUrl, name: `Fixture MON-2 ${route.journey}`, qty: 1 }],
      refreshInterval: 1,
      dropExpectedAt: '',
      walmartSkipMonitoring: true,
    });
    await new Promise((r) => setTimeout(r, 800));
    const urlBeforeReload = page.url();
    assert.ok(
      urlBeforeReload.includes('samsclub.com'),
      `FIX-3 MON-2: Sam's tab must stay on samsclub.com before reload during walmart-only poll on ${pageUrl}, got ${urlBeforeReload}`
    );
    await page.reload({ waitUntil: 'domcontentloaded' });
    await new Promise((r) => setTimeout(r, 2000));
    const urlAfterReload = page.url();
    assert.ok(
      urlAfterReload.includes('samsclub.com'),
      `FIX-3 MON-2: Sam's tab must stay on samsclub.com after reload during walmart-only poll on ${pageUrl}, got ${urlAfterReload}`
    );
    assert.ok(
      normalizeProductUrl(urlAfterReload) === normSamsPageUrl,
      `FIX-3 MON-2: Sam's tab URL must not change during walmart-only poll on ${pageUrl}, got ${urlAfterReload}`
    );
    const afterReload = await sendBg(popup, { type: 'GET_MONITOR_STATUS' });
    const reloadProducts = afterReload?.products || [];
    const reloadInQueue = afterReload?.inQueueUrls || [];
    assert.ok(
      reloadProducts.length && reloadProducts.every((p) => /walmart\.com/i.test(p.url)),
      `FIX-3 MON-2: walmart-only monitor must send only walmart.com products on ${pageUrl}, got ${JSON.stringify(reloadProducts)}`
    );
    assert.ok(
      !reloadProducts.some((p) => /samsclub\.com/i.test(p.url)),
      `FIX-3 MON-2: samsclub URL must be excluded from walmart-only monitor on ${pageUrl}, got ${JSON.stringify(reloadProducts)}`
    );
    assert.equal(
      reloadInQueue.length,
      0,
      `FIX-3 MON-2: Sam's page reload during walmart-only poll must not arm inQueueUrls on ${pageUrl}, got ${JSON.stringify(reloadInQueue)}`
    );
    assert.ok(
      !reloadInQueue.some((u) => normalizeProductUrl(u) === normSamsPageUrl),
      `FIX-3 MON-2: Sam's page URL must not be sacred lock key during walmart-only poll on ${pageUrl}, got ${JSON.stringify(reloadInQueue)}`
    );
    assert.ok(
      logs.filter((l) => l.includes('[TCH] init')).length >= 2,
      `FIX-3 MON-2: Sam's page reload must re-init content script on ${pageUrl}, got: ${logs.slice(-8).join(' | ') || '(none)'}`
    );
    const navFailTypes = ['WALMART_NAV_FAILED', 'NAV_FAILED', 'WALMART_NAV_FAILED', 'NAV_FAILED'];
    for (let i = 0; i < navFailTypes.length; i++) {
      await sendBg(popup, { type: navFailTypes[i], url: walmartProbeUrl });
      await new Promise((r) => setTimeout(r, 650));
      const cycle = await sendBg(popup, { type: 'GET_MONITOR_STATUS' });
      const cycleProducts = cycle?.products || [];
      const cycleInQueue = cycle?.inQueueUrls || [];
      const cycleNavLock = cycle?.navigationLock || [];
      assert.ok(
        cycleProducts.every((p) => /walmart\.com/i.test(p.url)),
        `FIX-3 MON-2: live poll cycle ${i + 1} must keep walmart-only products on ${pageUrl} after ${navFailTypes[i]}, got ${JSON.stringify(cycleProducts)}`
      );
      assert.equal(
        cycleInQueue.length,
        0,
        `FIX-3 MON-2: live poll cycle ${i + 1} must not arm inQueueUrls on Sam's ${pageUrl} after ${navFailTypes[i]}, got inQueueUrls=${JSON.stringify(cycleInQueue)}`
      );
      assert.ok(
        !cycleInQueue.some((u) => normalizeProductUrl(u) === normSamsPageUrl),
        `FIX-3 MON-2: live poll cycle ${i + 1} must not sacred-lock Sam's ${normSamsPageUrl} after ${navFailTypes[i]}`
      );
      if (cycleNavLock.some((u) => normalizeProductUrl(u) === normWalmartProbeUrl)) {
        assert.ok(
          !cycleInQueue.some((u) => normalizeProductUrl(u) === normWalmartProbeUrl),
          `FIX-3 MON-2: live poll cycle ${i + 1} navigationLock alone must not imply sacred lock on ${normWalmartProbeUrl} after ${navFailTypes[i]}`
        );
      }
      const urlDuringCycle = page.url();
      assert.ok(
        urlDuringCycle.includes('samsclub.com'),
        `FIX-3 MON-2: Sam's tab must stay on samsclub.com during live poll cycle ${i + 1} on ${pageUrl}, got ${urlDuringCycle}`
      );
    }
    await new Promise((r) => setTimeout(r, 2500));
    const afterPollWait = await sendBg(popup, { type: 'GET_MONITOR_STATUS' });
    const liveProducts = afterPollWait?.products || [];
    const liveInQueue = afterPollWait?.inQueueUrls || [];
    const liveNavLock = afterPollWait?.navigationLock || [];
    assert.ok(
      liveProducts.every((p) => /walmart\.com/i.test(p.url)),
      `FIX-3 MON-2: live poll must keep walmart-only products on ${pageUrl}, got ${JSON.stringify(liveProducts)}`
    );
    assert.equal(
      liveInQueue.length,
      0,
      `FIX-3 MON-2: live poll must not arm inQueueUrls on Sam's ${pageUrl}, got inQueueUrls=${JSON.stringify(liveInQueue)}`
    );
    assert.ok(
      page.url().includes('samsclub.com'),
      `FIX-3 MON-2: Sam's tab must remain on samsclub.com after live poll on ${pageUrl}, got ${page.url()}`
    );
    if (liveNavLock.some((u) => normalizeProductUrl(u) === normWalmartProbeUrl)) {
      assert.ok(
        !liveInQueue.some((u) => normalizeProductUrl(u) === normWalmartProbeUrl),
        `FIX-3 MON-2: navigationLock alone must not imply sacred lock on ${normWalmartProbeUrl}`
      );
    }
    await sendBg(popup, { type: 'STOP_MONITOR' });
    await new Promise((r) => setTimeout(r, 300));
  }

  if (invariants.includes('mon2-target-live-poll-cycle')) {
    const targetProbePath = '/p/mock-mon2-walmart-tab/777';
    const targetProbeUrl = `http://www.target.com:${port}${targetProbePath}`;
    const normWalmartPageUrl = normalizeProductUrl(pageUrl);

    // Target-only monitor — Walmart tab must stay unmonitored (MON-2 retailer filter).
    await sendBg(popup, {
      type: 'START_MONITOR',
      products: [{ url: targetProbeUrl, name: `Fixture MON-2 ${route.journey}`, qty: 1 }],
      refreshInterval: 1,
      dropExpectedAt: '',
      walmartSkipMonitoring: true,
    });
    await new Promise((r) => setTimeout(r, 800));
    const urlBeforeReload = page.url();
    assert.ok(
      urlBeforeReload.includes('walmart.com'),
      `FIX-3 MON-2: Walmart tab must stay on walmart.com before reload during target-only poll on ${pageUrl}, got ${urlBeforeReload}`
    );
    await page.reload({ waitUntil: 'domcontentloaded' });
    await new Promise((r) => setTimeout(r, 2000));
    const urlAfterReload = page.url();
    assert.ok(
      urlAfterReload.includes('walmart.com'),
      `FIX-3 MON-2: Walmart tab must stay on walmart.com after reload during target-only poll on ${pageUrl}, got ${urlAfterReload}`
    );
    assert.ok(
      normalizeProductUrl(urlAfterReload) === normWalmartPageUrl,
      `FIX-3 MON-2: Walmart tab URL must not change during target-only poll on ${pageUrl}, got ${urlAfterReload}`
    );
    const afterReload = await sendBg(popup, { type: 'GET_MONITOR_STATUS' });
    const reloadProducts = afterReload?.products || [];
    const reloadInQueue = afterReload?.inQueueUrls || [];
    assert.ok(
      reloadProducts.length && reloadProducts.every((p) => /target\.com/i.test(p.url)),
      `FIX-3 MON-2: target-only monitor must send only target.com products on ${pageUrl}, got ${JSON.stringify(reloadProducts)}`
    );
    assert.ok(
      !reloadProducts.some((p) => /walmart\.com/i.test(p.url)),
      `FIX-3 MON-2: walmart URL must be excluded from target-only monitor on ${pageUrl}, got ${JSON.stringify(reloadProducts)}`
    );
    assert.equal(
      reloadInQueue.length,
      0,
      `FIX-3 MON-2: Walmart page reload during target-only poll must not arm inQueueUrls on ${pageUrl}, got ${JSON.stringify(reloadInQueue)}`
    );
    assert.ok(
      !reloadInQueue.some((u) => normalizeProductUrl(u) === normWalmartPageUrl),
      `FIX-3 MON-2: Walmart page URL must not be sacred lock key during target-only poll on ${pageUrl}, got ${JSON.stringify(reloadInQueue)}`
    );
    assert.ok(
      logs.filter((l) => l.includes('[WMT] init')).length >= 2,
      `FIX-3 MON-2: Walmart page reload must re-init content script on ${pageUrl}, got: ${logs.slice(-8).join(' | ') || '(none)'}`
    );
    // Live NAV_FAILED/ATC_SUCCESS cycles are covered offline (runMon2TargetLivePollCycleOfflineTests).
    // Target bg poll navigates the active tab and closes the extension popup — skip here.
    await new Promise((r) => setTimeout(r, 2500));
    const afterPollWait = await sendBg(popup, { type: 'GET_MONITOR_STATUS' });
    const liveProducts = afterPollWait?.products || [];
    const liveInQueue = afterPollWait?.inQueueUrls || [];
    assert.ok(
      liveProducts.every((p) => /target\.com/i.test(p.url)),
      `FIX-3 MON-2: live poll must keep target-only products on ${pageUrl}, got ${JSON.stringify(liveProducts)}`
    );
    assert.equal(
      liveInQueue.length,
      0,
      `FIX-3 MON-2: live poll must not arm inQueueUrls on Walmart ${pageUrl}, got inQueueUrls=${JSON.stringify(liveInQueue)}`
    );
    assert.ok(
      page.url().includes('walmart.com'),
      `FIX-3 MON-2: Walmart tab must remain on walmart.com after live poll on ${pageUrl}, got ${page.url()}`
    );
    await sendBg(popup, { type: 'STOP_MONITOR' });
    await new Promise((r) => setTimeout(r, 300));
  }

  if (invariants.includes('wm2-live-poll-cycle')) {
    const monitorUrl = route.livePollMonitorPath
      ? `http://${route.host}:${port}${route.livePollMonitorPath}`
      : pageUrl;
    const normMonitorUrl = normalizeProductUrl(monitorUrl);

    // Live background poll: pre-drop NAV_FAILED must never arm sacred lock during real poll cycles.
    await sendBg(popup, {
      type: 'START_MONITOR',
      products: [{ url: monitorUrl, name: `Fixture WM-2 ${route.journey}`, qty: 1 }],
      refreshInterval: 1,
      dropExpectedAt: '',
      walmartSkipMonitoring: true,
    });
    await sendBg(popup, { type: 'WALMART_NAV_FAILED', url: monitorUrl });
    await sendBg(popup, { type: 'NAV_FAILED', url: monitorUrl });
    await sendBg(popup, { type: 'WALMART_NAV_FAILED', url: monitorUrl });
    await new Promise((r) => setTimeout(r, 2500));
    const afterPollWait = await sendBg(popup, { type: 'GET_MONITOR_STATUS' });
    const liveInQueue = afterPollWait?.inQueueUrls || [];
    const liveNavLock = afterPollWait?.navigationLock || [];
    assert.equal(
      liveInQueue.length,
      0,
      `FIX-3 WM-2: live poll must not arm inQueueUrls on pre-drop ${normMonitorUrl}, got inQueueUrls=${JSON.stringify(liveInQueue)}`
    );
    if (liveNavLock.some((u) => normalizeProductUrl(u) === normMonitorUrl)) {
      assert.ok(
        !liveInQueue.some((u) => normalizeProductUrl(u) === normMonitorUrl),
        `FIX-3 WM-2: navigationLock alone must not imply sacred lock on pre-drop ${normMonitorUrl}`
      );
    }
    await sendBg(popup, { type: 'STOP_MONITOR' });
    await new Promise((r) => setTimeout(r, 300));
  }

  if (invariants.includes('tgt-live-poll-cycle')) {
    const monitorUrl = route.monitorProductPath
      ? `http://${route.host}:${port}${route.monitorProductPath}`
      : pageUrl;
    const normMonitorUrl = normalizeProductUrl(monitorUrl);

    // Live background poll: Target product reload must re-init without arming sacred lock (TGT-1).
    await sendBg(popup, {
      type: 'START_MONITOR',
      products: [{ url: monitorUrl, name: `Fixture TGT ${route.journey}`, qty: 5 }],
      refreshInterval: 1,
      dropExpectedAt: '',
      walmartSkipMonitoring: true,
    });
    await new Promise((r) => setTimeout(r, 800));
    await page.reload({ waitUntil: 'domcontentloaded' });
    await new Promise((r) => setTimeout(r, 2000));
    const afterReload = await sendBg(popup, { type: 'GET_MONITOR_STATUS' });
    const reloadInQueue = afterReload?.inQueueUrls || [];
    assert.equal(
      reloadInQueue.length,
      0,
      `FIX-3 ${route.journey}: Target product reload during live poll must not arm inQueueUrls on ${normMonitorUrl}, got ${JSON.stringify(reloadInQueue)}`
    );
    assert.ok(
      logs.filter((l) => l.includes('[TCH] init')).length >= 2,
      `FIX-3 ${route.journey}: Target product reload must re-init content script on ${pageUrl}, got: ${logs.slice(-8).join(' | ') || '(none)'}`
    );
    const liveSignalTypes = ['ATC_SUCCESS', 'NAV_FAILED', 'ATC_SUCCESS', 'NAV_FAILED'];
    for (let i = 0; i < liveSignalTypes.length; i++) {
      if (liveSignalTypes[i] === 'ATC_SUCCESS') {
        await sendBgFireAndForget(popup, { type: 'ATC_SUCCESS', url: monitorUrl });
      } else {
        await sendBg(popup, { type: liveSignalTypes[i], url: monitorUrl });
      }
      await new Promise((r) => setTimeout(r, 650));
      const cycle = await sendBg(popup, { type: 'GET_MONITOR_STATUS' });
      const cycleInQueue = cycle?.inQueueUrls || [];
      const cycleNavLock = cycle?.navigationLock || [];
      assert.equal(
        cycleInQueue.length,
        0,
        `FIX-3 ${route.journey}: live poll cycle ${i + 1} must not arm inQueueUrls on ${normMonitorUrl} after ${liveSignalTypes[i]}, got inQueueUrls=${JSON.stringify(cycleInQueue)}`
      );
      if (cycleNavLock.some((u) => normalizeProductUrl(u) === normMonitorUrl)) {
        assert.ok(
          !cycleInQueue.some((u) => normalizeProductUrl(u) === normMonitorUrl),
          `FIX-3 ${route.journey}: live poll cycle ${i + 1} navigationLock alone must not imply sacred lock on ${normMonitorUrl} after ${liveSignalTypes[i]}`
        );
      }
    }
    await new Promise((r) => setTimeout(r, 2500));
    const afterPollWait = await sendBg(popup, { type: 'GET_MONITOR_STATUS' });
    const liveInQueue = afterPollWait?.inQueueUrls || [];
    const liveNavLock = afterPollWait?.navigationLock || [];
    assert.equal(
      liveInQueue.length,
      0,
      `FIX-3 ${route.journey}: live poll must not arm inQueueUrls on ${normMonitorUrl}, got inQueueUrls=${JSON.stringify(liveInQueue)}`
    );
    if (liveNavLock.some((u) => normalizeProductUrl(u) === normMonitorUrl)) {
      assert.ok(
        !liveInQueue.some((u) => normalizeProductUrl(u) === normMonitorUrl),
        `FIX-3 ${route.journey}: navigationLock alone must not imply sacred lock on ${normMonitorUrl}`
      );
    }
    await sendBg(popup, { type: 'STOP_MONITOR' });
    await new Promise((r) => setTimeout(r, 300));
  }

  if (invariants.includes('tgt4-live-poll-cycle')) {
    const monitorUrl = route.monitorProductPath
      ? `http://${route.host}:${port}${route.monitorProductPath}`
      : pageUrl;
    const normMonitorUrl = normalizeProductUrl(monitorUrl);
    const normPageUrl = normalizeProductUrl(pageUrl);
    const isCrossPageReview = Boolean(
      route.monitorProductPath && route.path !== route.monitorProductPath
    );
    const navFailedUrl = isCrossPageReview ? monitorUrl : pageUrl;

    // Live background poll: checkout review reload must preserve TGT-4 manual stop (no sacred lock).
    await sendBg(popup, {
      type: 'START_MONITOR',
      products: [{ url: monitorUrl, name: `Fixture TGT-4 ${route.journey}`, qty: 5 }],
      refreshInterval: 1,
      dropExpectedAt: '',
      walmartSkipMonitoring: true,
    });
    await new Promise((r) => setTimeout(r, 800));
    await page.reload({ waitUntil: 'domcontentloaded' });
    await new Promise((r) => setTimeout(r, 2000));
    const afterReload = await sendBg(popup, { type: 'GET_MONITOR_STATUS' });
    const reloadInQueue = afterReload?.inQueueUrls || [];
    assert.equal(
      reloadInQueue.length,
      0,
      `FIX-3 TGT-4: checkout reload during live poll must not arm inQueueUrls on ${pageUrl}, got ${JSON.stringify(reloadInQueue)}`
    );
    assert.ok(
      logs.filter((l) => l.includes('[TCH] review reached')).length >= 2,
      `FIX-3 TGT-4: checkout reload must re-detect review on ${pageUrl}, got: ${logs.slice(-8).join(' | ') || '(none)'}`
    );
    assert.ok(
      !logs.some((l) => l.includes('autoPlaceOrder: clicking Place Order')),
      `FIX-3 TGT-4: checkout reload during live poll must not auto-click Place Order on ${pageUrl}`
    );
    const clickedAfterReload = await page.evaluate(() => {
      const btn = document.querySelector('[data-test="placeOrderButton"]');
      return btn?.dataset?.tchFixtureClicked === '1';
    });
    assert.equal(
      clickedAfterReload,
      false,
      'FIX-3 TGT-4: Place Order button must remain unclicked after checkout reload during live poll'
    );
    if (isCrossPageReview) {
      assert.ok(
        !reloadInQueue.some((u) => normalizeProductUrl(u) === normPageUrl),
        `FIX-3 TGT-4: review cross-page reload must not sacred-lock review tab ${normPageUrl}`
      );
    }
    const liveSignalTypes = ['NAV_FAILED', 'ATC_SUCCESS', 'NAV_FAILED'];
    for (let i = 0; i < liveSignalTypes.length; i++) {
      if (liveSignalTypes[i] === 'ATC_SUCCESS') {
        await sendBgFireAndForget(popup, { type: 'ATC_SUCCESS', url: monitorUrl });
      } else {
        await sendBg(popup, { type: liveSignalTypes[i], url: navFailedUrl });
      }
      await new Promise((r) => setTimeout(r, 650));
      const cycle = await sendBg(popup, { type: 'GET_MONITOR_STATUS' });
      const cycleInQueue = cycle?.inQueueUrls || [];
      assert.equal(
        cycleInQueue.length,
        0,
        `FIX-3 TGT-4: live poll cycle ${i + 1} must not arm inQueueUrls on checkout ${pageUrl} after ${liveSignalTypes[i]}, got inQueueUrls=${JSON.stringify(cycleInQueue)}`
      );
      if (isCrossPageReview) {
        assert.ok(
          !cycleInQueue.some((u) => normalizeProductUrl(u) === normPageUrl),
          `FIX-3 TGT-4: review cross-page live poll cycle ${i + 1} must not sacred-lock review tab ${normPageUrl} after ${liveSignalTypes[i]}`
        );
      }
      if (cycle?.navigationLock?.some((u) => normalizeProductUrl(u) === normMonitorUrl)) {
        assert.ok(
          !cycleInQueue.some((u) => normalizeProductUrl(u) === normMonitorUrl),
          `FIX-3 TGT-4: live poll cycle ${i + 1} navigationLock alone must not imply sacred lock on ${normMonitorUrl} after ${liveSignalTypes[i]}`
        );
      }
    }
    await new Promise((r) => setTimeout(r, 2500));
    const afterPollWait = await sendBg(popup, { type: 'GET_MONITOR_STATUS' });
    assert.equal(
      afterPollWait?.inQueueUrls?.length || 0,
      0,
      `FIX-3 TGT-4: live poll must not arm inQueueUrls on checkout ${pageUrl}, got inQueueUrls=${JSON.stringify(afterPollWait?.inQueueUrls || [])}`
    );
    await sendBg(popup, { type: 'STOP_MONITOR' });
    await new Promise((r) => setTimeout(r, 300));
  }

  if (invariants.includes('tgt-signin-live-poll-cycle')) {
    const monitorUrl = route.monitorProductPath
      ? `http://${route.host}:${port}${route.monitorProductPath}`
      : pageUrl;
    const normMonitorUrl = normalizeProductUrl(monitorUrl);
    const normPageUrl = normalizeProductUrl(pageUrl);
    const isCrossPageSignin = Boolean(
      route.monitorProductPath && route.path !== route.monitorProductPath
    );
    const navFailedUrl = isCrossPageSignin ? monitorUrl : pageUrl;

    // Live background poll: checkout sign-in reload must stay on pending step (no review, no sacred lock).
    await sendBg(popup, {
      type: 'START_MONITOR',
      products: [{ url: monitorUrl, name: `Fixture TGT-4 signin ${route.journey}`, qty: 5 }],
      refreshInterval: 1,
      dropExpectedAt: '',
      walmartSkipMonitoring: true,
    });
    await new Promise((r) => setTimeout(r, 800));
    await page.reload({ waitUntil: 'domcontentloaded' });
    await new Promise((r) => setTimeout(r, 2000));
    const afterReload = await sendBg(popup, { type: 'GET_MONITOR_STATUS' });
    const reloadInQueue = afterReload?.inQueueUrls || [];
    assert.equal(
      reloadInQueue.length,
      0,
      `FIX-3 TGT-4: signin reload during live poll must not arm inQueueUrls on ${pageUrl}, got ${JSON.stringify(reloadInQueue)}`
    );
    assert.ok(
      logs.filter((l) => l.includes('checkout pending: signin')).length >= 2,
      `FIX-3 TGT-4: signin reload must re-detect signin gate on ${pageUrl}, got: ${logs.slice(-8).join(' | ') || '(none)'}`
    );
    assert.ok(
      !logs.some((l) => l.includes('[TCH] review reached')),
      `FIX-3 TGT-4: signin reload during live poll must not reach review on ${pageUrl}`
    );
    if (isCrossPageSignin) {
      assert.ok(
        !reloadInQueue.some((u) => normalizeProductUrl(u) === normPageUrl),
        `FIX-3 TGT-4: signin cross-page reload must not sacred-lock signin tab ${normPageUrl}`
      );
    }
    const liveSignalTypes = ['NAV_FAILED', 'ATC_SUCCESS', 'NAV_FAILED'];
    for (let i = 0; i < liveSignalTypes.length; i++) {
      if (liveSignalTypes[i] === 'ATC_SUCCESS') {
        await sendBgFireAndForget(popup, { type: 'ATC_SUCCESS', url: monitorUrl });
      } else {
        await sendBg(popup, { type: liveSignalTypes[i], url: navFailedUrl });
      }
      await new Promise((r) => setTimeout(r, 650));
      const cycle = await sendBg(popup, { type: 'GET_MONITOR_STATUS' });
      const cycleInQueue = cycle?.inQueueUrls || [];
      assert.equal(
        cycleInQueue.length,
        0,
        `FIX-3 TGT-4: signin live poll cycle ${i + 1} must not arm inQueueUrls on ${pageUrl} after ${liveSignalTypes[i]}, got inQueueUrls=${JSON.stringify(cycleInQueue)}`
      );
      if (isCrossPageSignin) {
        assert.ok(
          !cycleInQueue.some((u) => normalizeProductUrl(u) === normPageUrl),
          `FIX-3 TGT-4: signin cross-page live poll cycle ${i + 1} must not sacred-lock signin tab ${normPageUrl} after ${liveSignalTypes[i]}`
        );
      }
      if (cycle?.navigationLock?.some((u) => normalizeProductUrl(u) === normMonitorUrl)) {
        assert.ok(
          !cycleInQueue.some((u) => normalizeProductUrl(u) === normMonitorUrl),
          `FIX-3 TGT-4: signin live poll cycle ${i + 1} navigationLock alone must not imply sacred lock on ${normMonitorUrl} after ${liveSignalTypes[i]}`
        );
      }
    }
    await new Promise((r) => setTimeout(r, 2500));
    const afterPollWait = await sendBg(popup, { type: 'GET_MONITOR_STATUS' });
    assert.equal(
      afterPollWait?.inQueueUrls?.length || 0,
      0,
      `FIX-3 TGT-4: signin live poll must not arm inQueueUrls on ${pageUrl}, got inQueueUrls=${JSON.stringify(afterPollWait?.inQueueUrls || [])}`
    );
    assert.ok(
      !logs.some((l) => l.includes('retry attempt')),
      `FIX-3 TGT-4: signin live poll must not schedule checkout retry on ${pageUrl}`
    );
    await sendBg(popup, { type: 'STOP_MONITOR' });
    await new Promise((r) => setTimeout(r, 300));
  }

  if (invariants.includes('sc4-live-poll-cycle')) {
    const monitorUrl = route.monitorProductPath
      ? `http://${route.host}:${port}${route.monitorProductPath}`
      : pageUrl;
    const normMonitorUrl = normalizeProductUrl(monitorUrl);

    await sendBg(popup, {
      type: 'START_MONITOR',
      products: [{ url: monitorUrl, name: `Fixture SC-4 ${route.journey}`, qty: 5 }],
      refreshInterval: 1,
      dropExpectedAt: '',
      walmartSkipMonitoring: true,
    });
    await new Promise((r) => setTimeout(r, 800));
    await page.reload({ waitUntil: 'domcontentloaded' });
    await new Promise((r) => setTimeout(r, 2000));
    const afterReload = await sendBg(popup, { type: 'GET_MONITOR_STATUS' });
    assert.equal(
      afterReload?.inQueueUrls?.length || 0,
      0,
      `FIX-3 SC-4: checkout reload during live poll must not arm inQueueUrls on ${pageUrl}`
    );
    assert.ok(
      logs.filter((l) => l.includes('[SC] review reached')).length >= 2,
      `FIX-3 SC-4: checkout reload must re-detect review on ${pageUrl}, got: ${logs.slice(-8).join(' | ') || '(none)'}`
    );
    assert.ok(
      !logs.some((l) => l.includes('autoPlaceOrder: clicking Place Order')),
      `FIX-3 SC-4: checkout reload during live poll must not auto-click Place Order on ${pageUrl}`
    );
    const liveSignalTypes = ['SAMS_NAV_FAILED', 'ATC_SUCCESS', 'SAMS_NAV_FAILED'];
    for (let i = 0; i < liveSignalTypes.length; i++) {
      if (liveSignalTypes[i] === 'ATC_SUCCESS') {
        await sendBgFireAndForget(popup, { type: 'ATC_SUCCESS', url: monitorUrl });
      } else {
        await sendBgFireAndForget(popup, { type: liveSignalTypes[i], url: monitorUrl });
      }
      await new Promise((r) => setTimeout(r, 650));
      const cycle = await sendBg(popup, { type: 'GET_MONITOR_STATUS' });
      const cycleInQueue = cycle?.inQueueUrls || [];
      assert.equal(
        cycleInQueue.length,
        0,
        `FIX-3 SC-4: live poll cycle ${i + 1} must not arm inQueueUrls on checkout ${pageUrl} after ${liveSignalTypes[i]}, got inQueueUrls=${JSON.stringify(cycleInQueue)}`
      );
    }
    await sendBg(popup, { type: 'STOP_MONITOR' });
    await new Promise((r) => setTimeout(r, 300));
  }

  // WM-5: after QUEUE_TIMEOUT, background poll must re-arm navigationLock (no sacred lock).
  if (invariants.includes('wm5-poll-recovery-rearm')) {
    const recoveryPath =
      route.pollRecoveryProductPath || route.sacredLockProductPath || route.monitorProductPath;
    const monitorUrl = recoveryPath
      ? `http://${route.host}:${port}${recoveryPath}`
      : pageUrl;
    const normMonitorUrl = normalizeProductUrl(monitorUrl);

    const postTimeout = await sendBg(popup, { type: 'GET_MONITOR_STATUS' });
    assert.equal(
      postTimeout?.inQueueUrls?.length || 0,
      0,
      `FIX-3 WM-5: QUEUE_TIMEOUT must clear inQueueUrls before poll recovery on ${normMonitorUrl}`
    );
    assert.ok(
      !(postTimeout?.navigationLock || []).some((u) => normalizeProductUrl(u) === normMonitorUrl),
      `FIX-3 WM-5: QUEUE_TIMEOUT must clear navigationLock before poll recovery on ${normMonitorUrl}, got ${JSON.stringify(postTimeout?.navigationLock || [])}`
    );

    await sendBg(popup, { type: 'STOP_MONITOR' });
    await new Promise((r) => setTimeout(r, 300));
    await sendBg(popup, {
      type: 'START_MONITOR',
      products: [{ url: monitorUrl, name: 'Fixture WM-5 poll recovery', qty: 1 }],
      refreshInterval: 1,
      dropExpectedAt: '',
      walmartSkipMonitoring: true,
      errorRetryDelayMs: 500,
    });
    await focusMonitorProductTab(page, monitorUrl);

    // Match wm4/wm6 poll-recovery: allow monitor tab + content script to load before sampling.
    await new Promise((r) => setTimeout(r, POLL_RECOVERY_ARM_WAIT_MS));

    let sawLockArmed = false;
    let sawLockCleared = false;
    let sawLockRearmed = false;
    for (let i = 0; i < POLL_RECOVERY_STATUS_CYCLES; i++) {
      await new Promise((r) => setTimeout(r, POLL_RECOVERY_STATUS_INTERVAL_MS));
      const cycle = await sendBg(popup, { type: 'GET_MONITOR_STATUS' });
      const cycleInQueue = cycle?.inQueueUrls || [];
      const cycleNavLock = cycle?.navigationLock || [];
      assert.equal(
        cycleInQueue.length,
        0,
        `FIX-3 WM-5: poll recovery after QUEUE_TIMEOUT must not arm inQueueUrls on ${normMonitorUrl}, got inQueueUrls=${JSON.stringify(cycleInQueue)}`
      );
      const hasLock = cycleNavLock.some((u) => normalizeProductUrl(u) === normMonitorUrl);
      if (hasLock) sawLockArmed = true;
      if (sawLockArmed && !hasLock) sawLockCleared = true;
      if (sawLockCleared && hasLock) {
        sawLockRearmed = true;
        break;
      }
    }
    assert.ok(
      sawLockArmed,
      `FIX-3 WM-5: background poll must arm navigationLock before recovery on ${normMonitorUrl}`
    );
    assert.ok(
      sawLockCleared,
      `FIX-3 WM-5: poll must clear navigationLock via NAV_FAILED before re-arm on ${normMonitorUrl}`
    );
    assert.ok(
      sawLockRearmed,
      `FIX-3 WM-5: background poll must re-arm navigationLock after QUEUE_TIMEOUT on ${normMonitorUrl}`
    );
    const afterRecovery = await sendBg(popup, { type: 'GET_MONITOR_STATUS' });
    const recoveryInQueue = afterRecovery?.inQueueUrls || [];
    const recoveryNavLock = afterRecovery?.navigationLock || [];
    assert.equal(
      recoveryInQueue.length,
      0,
      `FIX-3 WM-5: poll recovery must not arm inQueueUrls on ${normMonitorUrl}, got inQueueUrls=${JSON.stringify(recoveryInQueue)}`
    );
    assert.ok(
      recoveryNavLock.some((u) => normalizeProductUrl(u) === normMonitorUrl),
      `FIX-3 WM-5: poll recovery must hold navigationLock on ${normMonitorUrl}, got ${JSON.stringify(recoveryNavLock)}`
    );
    await sendBg(popup, { type: 'STOP_MONITOR' });
    await new Promise((r) => setTimeout(r, 300));
  }

  // SC-4 / SC-6 / SC-3 / WM-4 / WM-6: after error-path NAV_FAILED, background poll must re-arm navigationLock (no sacred lock).
  if (
    invariants.includes('sc4-poll-recovery-rearm') ||
    invariants.includes('tgt-poll-recovery-rearm') ||
    invariants.includes('sc6-poll-recovery-rearm') ||
    invariants.includes('sc2-cart-poll-recovery-rearm') ||
    invariants.includes('sc3-poll-recovery-rearm') ||
    invariants.includes('wm4-poll-recovery-rearm') ||
    invariants.includes('wm6-poll-recovery-rearm')
  ) {
    const pollRecoveryLabel = invariants.includes('wm4-poll-recovery-rearm')
      ? 'WM-4'
      : invariants.includes('wm6-poll-recovery-rearm')
        ? 'WM-6'
        : invariants.includes('tgt-poll-recovery-rearm')
          ? 'TGT-4'
          : invariants.includes('sc4-poll-recovery-rearm')
            ? 'SC-4'
            : invariants.includes('sc3-poll-recovery-rearm')
              ? 'SC-3'
              : invariants.includes('sc2-cart-poll-recovery-rearm')
                ? 'SC-2'
                : 'SC-6';
    const monitorUrl = route.pollRecoveryProductPath
      ? `http://${route.host}:${port}${route.pollRecoveryProductPath}`
      : route.monitorProductPath
        ? `http://${route.host}:${port}${route.monitorProductPath}`
        : pageUrl;
    const normMonitorUrl = normalizeProductUrl(monitorUrl);

    await sendBg(popup, { type: 'STOP_MONITOR' });
    await new Promise((r) => setTimeout(r, 300));
    await sendBg(popup, {
      type: 'START_MONITOR',
      products: [
        {
          url: monitorUrl,
          name: `Fixture ${pollRecoveryLabel} ${route.journey} poll recovery`,
          qty: route.monitorQty || 5,
        },
      ],
      refreshInterval: 1,
      dropExpectedAt: '',
      walmartSkipMonitoring: true,
      errorRetryDelayMs: 500,
    });
    await focusMonitorProductTab(page, monitorUrl);

    await new Promise((r) => setTimeout(r, POLL_RECOVERY_ARM_WAIT_MS));

    let sawLockArmed = false;
    let sawLockCleared = false;
    let sawLockRearmed = false;
    for (let i = 0; i < POLL_RECOVERY_STATUS_CYCLES; i++) {
      await new Promise((r) => setTimeout(r, POLL_RECOVERY_STATUS_INTERVAL_MS));
      const cycle = await sendBg(popup, { type: 'GET_MONITOR_STATUS' });
      const cycleInQueue = cycle?.inQueueUrls || [];
      const cycleNavLock = cycle?.navigationLock || [];
      assert.equal(
        cycleInQueue.length,
        0,
        `FIX-3 ${pollRecoveryLabel}: poll recovery must never arm inQueueUrls on ${normMonitorUrl}, got inQueueUrls=${JSON.stringify(cycleInQueue)}`
      );
      const hasLock = cycleNavLock.some((u) => normalizeProductUrl(u) === normMonitorUrl);
      if (hasLock) sawLockArmed = true;
      if (sawLockArmed && !hasLock) sawLockCleared = true;
      if (sawLockCleared && hasLock) {
        sawLockRearmed = true;
        break;
      }
    }
    assert.ok(
      sawLockArmed,
      `FIX-3 ${pollRecoveryLabel}: background poll must arm navigationLock before recovery on ${normMonitorUrl}`
    );
    assert.ok(
      sawLockCleared,
      `FIX-3 ${pollRecoveryLabel}: NAV_FAILED must clear navigationLock for poll retry on ${normMonitorUrl}`
    );
    assert.ok(
      sawLockRearmed,
      `FIX-3 ${pollRecoveryLabel}: background poll must re-arm navigationLock after error-path NAV_FAILED on ${normMonitorUrl}`
    );
    const afterRecovery = await sendBg(popup, { type: 'GET_MONITOR_STATUS' });
    const recoveryInQueue = afterRecovery?.inQueueUrls || [];
    const recoveryNavLock = afterRecovery?.navigationLock || [];
    assert.equal(
      recoveryInQueue.length,
      0,
      `FIX-3 ${pollRecoveryLabel}: poll recovery must not arm inQueueUrls on ${normMonitorUrl}, got inQueueUrls=${JSON.stringify(recoveryInQueue)}`
    );
    assert.ok(
      recoveryNavLock.some((u) => normalizeProductUrl(u) === normMonitorUrl),
      `FIX-3 ${pollRecoveryLabel}: poll recovery must hold navigationLock on ${normMonitorUrl}, got ${JSON.stringify(recoveryNavLock)}`
    );
    await sendBg(popup, { type: 'STOP_MONITOR' });
    await new Promise((r) => setTimeout(r, 300));
  }

  if (invariants.includes('sc5-sc6-live-poll-cycle')) {
    const monitorUrl = route.monitorProductPath
      ? `http://${route.host}:${port}${route.monitorProductPath}`
      : pageUrl;
    const normMonitorUrl = normalizeProductUrl(monitorUrl);

    // Live background poll: FCFS signals must never arm sacred lock during real poll cycles.
    await sendBg(popup, {
      type: 'START_MONITOR',
      products: [{ url: monitorUrl, name: `Fixture SC ${route.journey}`, qty: route.monitorQty || 5 }],
      refreshInterval: 1,
      dropExpectedAt: '',
      walmartSkipMonitoring: true,
    });
    await new Promise((r) => setTimeout(r, 800));
    // Reload FCFS tab during live poll — must re-init without arming sacred lock (SC-5/SC-6).
    await page.reload({ waitUntil: 'domcontentloaded' });
    await new Promise((r) => setTimeout(r, 2000));
    const afterReload = await sendBg(popup, { type: 'GET_MONITOR_STATUS' });
    const reloadInQueue = afterReload?.inQueueUrls || [];
    assert.equal(
      reloadInQueue.length,
      0,
      `FIX-3 ${route.journey}: FCFS page reload during live poll must not arm inQueueUrls on ${normMonitorUrl}, got ${JSON.stringify(reloadInQueue)}`
    );
    assert.ok(
      logs.filter((l) => l.includes('[TCH] init')).length >= 2,
      `FIX-3 ${route.journey}: FCFS reload must re-init content script on ${pageUrl}, got: ${logs.slice(-8).join(' | ') || '(none)'}`
    );
    if (route.journey === 'SC-6') {
      assert.ok(
        logs.filter((l) => l.includes('handleProductPage — FCFS ATC')).length >= 2,
        `FIX-3 SC-6: restock reload must re-run FCFS product handler on ${pageUrl}, got: ${logs.slice(-8).join(' | ') || '(none)'}`
      );
    } else if (route.journey === 'SC-4') {
      assert.ok(
        logs.filter((l) => l.includes('[SC] review reached')).length >= 2,
        `FIX-3 SC-4: checkout reload must re-detect review on ${pageUrl}, got: ${logs.slice(-8).join(' | ') || '(none)'}`
      );
    } else if (route.journey === 'SC-2') {
      assert.ok(
        logs.filter((l) => l.includes('Clicking checkout button')).length >= 1 ||
          logs.filter((l) => l.includes('[TCH] init: cart')).length >= 1,
        `FIX-3 SC-2: cart reload must re-init FCFS cart handler on ${pageUrl}, got: ${logs.slice(-8).join(' | ') || '(none)'}`
      );
    } else if (route.journey === 'SC-3' && invariants.includes('sc3-disabled-atc')) {
      assert.ok(
        logs.filter((l) => l.includes('FCFS restock wait')).length >= 2,
        `FIX-3 SC-3: disabled ATC reload must re-enter FCFS restock wait on ${pageUrl}, got: ${logs.slice(-8).join(' | ') || '(none)'}`
      );
      assert.ok(
        !logs.some((l) => l.includes('Clicking ATC button')),
        `FIX-3 SC-3: disabled ATC live poll must not click on ${pageUrl}`
      );
    } else {
      // SC-5: first ATC may navigate to cart; reload re-inits there without sacred lock.
      assert.ok(
        logs.filter((l) => l.includes('[TCH] init: cart')).length >= 1 ||
          logs.filter((l) => l.includes('Clicking ATC button')).length >= 2,
        `FIX-3 SC-5: FCFS reload must re-init after ATC flow on ${pageUrl}, got: ${logs.slice(-8).join(' | ') || '(none)'}`
      );
    }
    // Repeated NAV_FAILED / ATC_SUCCESS during live poll — FCFS must never arm sacred lock (SC-5/SC-6).
    const liveSignalTypes = ['NAV_FAILED', 'ATC_SUCCESS', 'NAV_FAILED', 'ATC_SUCCESS'];
    for (let i = 0; i < liveSignalTypes.length; i++) {
      if (liveSignalTypes[i] === 'ATC_SUCCESS') {
        await sendBgFireAndForget(popup, { type: 'ATC_SUCCESS', url: monitorUrl });
      } else {
        await sendBg(popup, { type: liveSignalTypes[i], url: monitorUrl });
      }
      await new Promise((r) => setTimeout(r, 650));
      const cycle = await sendBg(popup, { type: 'GET_MONITOR_STATUS' });
      const cycleInQueue = cycle?.inQueueUrls || [];
      const cycleNavLock = cycle?.navigationLock || [];
      assert.equal(
        cycleInQueue.length,
        0,
        `FIX-3 ${route.journey}: live poll cycle ${i + 1} must not arm inQueueUrls on ${normMonitorUrl} after ${liveSignalTypes[i]}, got inQueueUrls=${JSON.stringify(cycleInQueue)}`
      );
      if (cycleNavLock.some((u) => normalizeProductUrl(u) === normMonitorUrl)) {
        assert.ok(
          !cycleInQueue.some((u) => normalizeProductUrl(u) === normMonitorUrl),
          `FIX-3 ${route.journey}: live poll cycle ${i + 1} navigationLock alone must not imply sacred lock on ${normMonitorUrl} after ${liveSignalTypes[i]}`
        );
      }
    }
    await new Promise((r) => setTimeout(r, 2500));
    const afterPollWait = await sendBg(popup, { type: 'GET_MONITOR_STATUS' });
    const liveInQueue = afterPollWait?.inQueueUrls || [];
    const liveNavLock = afterPollWait?.navigationLock || [];
    assert.equal(
      liveInQueue.length,
      0,
      `FIX-3 ${route.journey}: live poll must not arm inQueueUrls on ${normMonitorUrl}, got inQueueUrls=${JSON.stringify(liveInQueue)}`
    );
    // FCFS: navigationLock may be held during poll navigate, but must never pair with sacred lock.
    if (liveNavLock.some((u) => normalizeProductUrl(u) === normMonitorUrl)) {
      assert.ok(
        !liveInQueue.some((u) => normalizeProductUrl(u) === normMonitorUrl),
        `FIX-3 ${route.journey}: navigationLock alone must not imply sacred lock on ${normMonitorUrl}`
      );
    }
    await sendBg(popup, { type: 'STOP_MONITOR' });
    await new Promise((r) => setTimeout(r, 300));
  }

  if (invariants.includes('wm7-offer-id-ready')) {
    const productUrl = `http://${route.host}:${port}${route.monitorProductPath}`;
    const normProductUrl = normalizeProductUrl(productUrl);
    const expectedOid = route.expectedOfferId || 'FIXTURE-OID-WM7-777';
    const wm7Status = await sendBg(popup, { type: 'GET_MONITOR_STATUS' });
    const wm7Product = (wm7Status?.products || []).find(
      (p) => normalizeProductUrl(p.url) === normProductUrl
    );
    assert.equal(
      wm7Product?.oid,
      expectedOid,
      `FIX-3 WM-7: __NEXT_DATA__ must store oid ${expectedOid} on ${normProductUrl}, got ${JSON.stringify(wm7Product)}`
    );
  }

  if (invariants.includes('px-timeout-nav-failed')) {
    assert.ok(
      logs.some((l) => l.includes('PX/loading page detected')),
      `FIX-3 WM-6: expected PX guard log on ${pageUrl}, got: ${logs.slice(0, 10).join(' | ') || '(none)'}`
    );
    if (invariants.includes('px-timeout-ms-override')) {
      assert.ok(
        route.pxTimeoutMs > 0,
        `FIX-3 WM-6: px-timeout-ms-override route must declare pxTimeoutMs on ${pageUrl}`
      );
    }
    assert.ok(
      logs.some((l) => l.includes('PX page still showing') && l.includes('releasing nav lock')),
      `FIX-3 WM-6: expected PX timeout NAV_FAILED log on ${pageUrl}, got: ${logs.slice(0, 10).join(' | ') || '(none)'}`
    );
    assert.ok(
      !logs.some((l) => l.includes('Product-page queue detected')),
      `FIX-3 WM-6: PX page must not enter product-page queue wait on ${pageUrl}`
    );
    const after = await sendBg(popup, { type: 'GET_MONITOR_STATUS' });
    const afterInQueue = after?.inQueueUrls || [];
    const afterNavLock = after?.navigationLock || [];
    const productUrl = route.monitorProductPath
      ? `http://${route.host}:${port}${route.monitorProductPath}`
      : pageUrl;
    const normProductUrl = normalizeProductUrl(productUrl);
    assert.equal(
      afterInQueue.length,
      0,
      `FIX-3 WM-6: PX timeout must not arm inQueueUrls on ${pageUrl}, got ${JSON.stringify(afterInQueue)}`
    );
    assert.ok(
      !afterNavLock.some((u) => normalizeProductUrl(u) === normProductUrl),
      `FIX-3 WM-6: PX timeout must clear navigationLock for ${normProductUrl}, got ${JSON.stringify(afterNavLock)}`
    );
  }

  if (invariants.includes('mon3-live-poll-cycle')) {
    const lockPath = route.sacredLockProductPath;
    if (lockPath && /\/checkout/i.test(route.path)) {
      const lockUrl = `http://${route.host}:${port}${lockPath}`;
      const normLockUrl = normalizeProductUrl(lockUrl);

      await sendBg(popup, { type: 'STOP_MONITOR' }).catch(() => {});
      await sendBg(popup, {
        type: 'START_MONITOR',
        products: [{ url: lockUrl, name: `Fixture MON-3 ${route.journey}`, qty: 1 }],
        refreshInterval: 1,
        dropExpectedAt: '',
        walmartSkipMonitoring: true,
      });
      await sendBg(popup, { type: 'WALMART_IN_QUEUE', url: lockUrl });

      const checkoutUrlBefore = page.url();
      assert.ok(
        isInCheckoutFlow(checkoutUrlBefore),
        `FIX-3 MON-3: checkout tab must be in checkout flow before live poll on ${pageUrl}, got ${checkoutUrlBefore}`
      );

      await new Promise((r) => setTimeout(r, 2500));
      const checkoutUrlAfter = page.url();
      assert.ok(
        isInCheckoutFlow(checkoutUrlAfter),
        `FIX-3 MON-3: live poll must not navigate away from checkout flow on ${pageUrl}, got ${checkoutUrlAfter}`
      );
      assert.ok(
        checkoutUrlAfter.includes('/checkout'),
        `FIX-3 MON-3: sacred lock + checkout flow guard must keep tab on checkout during poll on ${pageUrl}, got ${checkoutUrlAfter}`
      );

      const checkoutPoll = await sendBg(popup, { type: 'GET_MONITOR_STATUS' });
      const checkoutInQueue = checkoutPoll?.inQueueUrls || [];
      const checkoutNavLock = checkoutPoll?.navigationLock || [];
      assert.ok(
        checkoutInQueue.some((u) => normalizeProductUrl(u) === normLockUrl),
        `FIX-3 MON-3: checkout live poll must keep sacred lock on ${normLockUrl}, got inQueueUrls=${JSON.stringify(checkoutInQueue)}`
      );
      assert.equal(
        pollWouldSkipNavigation(
          normLockUrl,
          new Set(checkoutInQueue),
          new Set(checkoutNavLock)
        ),
        true,
        `FIX-3 MON-3: poll must skip navigate while inQueueUrls holds on checkout ${normLockUrl}`
      );
      await sendBg(popup, { type: 'STOP_MONITOR' });
      await new Promise((r) => setTimeout(r, 300));
    } else if (route.path === '/ip/mock-predrop/123') {
      const productUrl = pageUrl;
      const normProductUrl = normalizeProductUrl(productUrl);

      await sendBg(popup, { type: 'STOP_MONITOR' }).catch(() => {});
      await sendBg(popup, {
        type: 'START_MONITOR',
        products: [{ url: productUrl, name: `Fixture MON-3 ${route.journey}`, qty: 1 }],
        refreshInterval: 1,
        dropExpectedAt: '',
        walmartSkipMonitoring: true,
      });

      let withNavLock = null;
      for (let i = 0; i < 40; i++) {
        await new Promise((r) => setTimeout(r, 400));
        const st = await sendBg(popup, { type: 'GET_MONITOR_STATUS' });
        if (
          Array.isArray(st?.navigationLock) &&
          st.navigationLock.some((u) => normalizeProductUrl(u) === normProductUrl)
        ) {
          withNavLock = st;
          break;
        }
      }
      assert.ok(
        withNavLock,
        `FIX-3 MON-3: live poll must set navigationLock on pre-drop ${normProductUrl}`
      );
      assert.equal(
        pollWouldSkipNavigation(
          normProductUrl,
          new Set(withNavLock.inQueueUrls || []),
          new Set(withNavLock.navigationLock || [])
        ),
        true,
        `FIX-3 MON-3: navigationLock must block poll re-navigation on ${normProductUrl}`
      );

      await sendBg(popup, { type: 'WALMART_NAV_FAILED', url: productUrl });
      const afterNavFail = await sendBg(popup, { type: 'GET_MONITOR_STATUS' });
      assert.ok(
        !(afterNavFail?.navigationLock || []).some(
          (u) => normalizeProductUrl(u) === normProductUrl
        ),
        `FIX-3 MON-3: WALMART_NAV_FAILED must clear navigationLock on ${normProductUrl}`
      );
      assert.equal(
        (afterNavFail?.inQueueUrls || []).length,
        0,
        `FIX-3 MON-3: WALMART_NAV_FAILED must not arm inQueueUrls on pre-drop ${normProductUrl}`
      );

      await sendBg(popup, { type: 'WALMART_IN_QUEUE', url: productUrl });
      const inQueue = await sendBg(popup, { type: 'GET_MONITOR_STATUS' });
      assert.ok(
        (inQueue?.inQueueUrls || []).some((u) => normalizeProductUrl(u) === normProductUrl),
        `FIX-3 MON-3: WALMART_IN_QUEUE must add inQueueUrls on ${normProductUrl}`
      );
      assert.equal(
        pollWouldSkipNavigation(
          normProductUrl,
          new Set(inQueue?.inQueueUrls || []),
          new Set(inQueue?.navigationLock || [])
        ),
        true,
        `FIX-3 MON-3: inQueueUrls must block poll re-navigation on ${normProductUrl}`
      );

      await sendBg(popup, { type: 'WALMART_NAV_FAILED', url: productUrl });
      const afterSacredNavFail = await sendBg(popup, { type: 'GET_MONITOR_STATUS' });
      assert.ok(
        (afterSacredNavFail?.inQueueUrls || []).some(
          (u) => normalizeProductUrl(u) === normProductUrl
        ),
        `FIX-3 MON-3: WALMART_NAV_FAILED must not clear inQueueUrls (WM-5) on ${normProductUrl}`
      );

      await sendBg(popup, {
        type: 'START_MONITOR',
        products: [{ url: productUrl, name: `Fixture MON-3 restart ${route.journey}`, qty: 1 }],
        refreshInterval: 1,
        dropExpectedAt: '',
        walmartSkipMonitoring: true,
      });
      const afterRestart = await sendBg(popup, { type: 'GET_MONITOR_STATUS' });
      assert.ok(
        !(afterRestart?.inQueueUrls || []).some(
          (u) => normalizeProductUrl(u) === normProductUrl
        ),
        `FIX-3 MON-3: START_MONITOR must clear prior inQueueUrls on ${normProductUrl}`
      );
      await sendBg(popup, { type: 'STOP_MONITOR' });
      await new Promise((r) => setTimeout(r, 300));
    }
  }
}

function routeWaitMs(route) {
  if (route.queueTimeoutMs > 0) return route.queueTimeoutMs + 900;
  if (route.priceGuardTimeoutMs > 0) return route.priceGuardTimeoutMs + 900;
  if (route.pxTimeoutMs > 0) return route.pxTimeoutMs + 900;
  if (route.invariants?.includes('nav-failed-releases-lock')) return 9500;
  if (route.atcWaitMs > 0) return route.atcWaitMs + 900;
  if (route.invariants?.includes('wm7-offer-id-ready')) return 2500;
  if (route.invariants?.includes('px-timeout-nav-failed')) return 3500;
  if (route.checkoutTimeoutMs > 0) return route.checkoutTimeoutMs + 900;
  if (route.invariants?.includes('wm6-cart-checkout-missing')) return 9500;
  if (route.invariants?.includes('tgt-cart-checkout-missing')) return 9500;
  if (route.invariants?.includes('tgt-cart-live-poll-cycle')) return 9500;
  if (route.invariants?.includes('sc6-cart-live-poll-cycle')) return 9500;
  if (route.invariants?.includes('sc6-checkout-spa-live-poll-cycle')) return route.checkoutTimeoutMs + 900;
  if (route.invariants?.includes('sc6-invisible-atc-live-poll-cycle')) {
    const atcMs = route.atcWaitMs > 0 ? route.atcWaitMs : 750;
    return atcMs + 900;
  }
  if (route.invariants?.includes('sc4-checkout-spa-timeout')) return route.checkoutTimeoutMs + 900;
  if (route.invariants?.includes('tgt4-checkout-spa-timeout')) return route.checkoutTimeoutMs + 900;
  if (route.invariants?.includes('tgt4-checkout-spa-live-poll-cycle')) return route.checkoutTimeoutMs + 900;
  if (route.invariants?.includes('sc4-shipping-payment-review')) return 10000;
  if (route.invariants?.includes('sc2-cart-checkout-missing')) return 9500;
  if (route.invariants?.includes('no-sacred-lock') && route.host.includes('samsclub')) return 2000;
  if (route.invariants?.includes('tgt4-manual-review')) return 5000;
  if (route.invariants?.includes('tgt-checkout-signin')) return 5000;
  return 6000;
}

async function enableExtension(popup, extensionId, timeout) {
  await popup.goto(`chrome-extension://${extensionId}/popup.html`, {
    waitUntil: 'domcontentloaded',
    timeout,
  });
  await popup.waitForSelector('#enableToggle', { timeout: 15000 });
  await popup.evaluate(() => {
    const toggle = document.getElementById('enableToggle');
    if (toggle && !toggle.checked) toggle.click();
  });
  await setStorage(popup, { enabled: true, walmartUseSavedSession: true });
}

async function main() {
  fixtureServer = await startFixtureServer();
  const { port } = fixtureServer;

  const launched = await launchWithExtension({
    profilePrefix: 'tch-fixture-e2e-',
    extraArgs: [`--host-resolver-rules=${hostResolverRules()}`],
  });
  browser = launched.browser;
  userDataDir = launched.userDataDir;
  const { extensionId, TIMEOUT } = launched;
  extensionContext = { extensionId, timeout: TIMEOUT };

  const popup = await browser.newPage();
  await enableExtension(popup, extensionId, TIMEOUT);

  let invariantRoutes = 0;

  for (const route of FIXTURE_E2E_ROUTES) {
    await applyRouteStorage(popup, route, port);

    const page = await browser.newPage();
    const logs = await attachCdpConsoleCapture(page);
    const url = `http://${route.host}:${port}${route.path}`;

    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: TIMEOUT });

    const fixtureAttr = await page.evaluate(() =>
      document.documentElement.getAttribute('data-tch-fixture')
    );
    assert.ok(fixtureAttr, `FIX-2 ${route.journey}: missing data-tch-fixture on ${url}`);

    if (route.invariants?.includes('wm5-pre-timeout-live-poll-cycle')) {
      await assertWm5PreTimeoutLivePollCycle(popup, route, page, port, logs);
    }

    if (
      route.invariants?.includes('wm4-qp-no-producturl') &&
      route.invariants?.includes('wm4-qp-cross-live-poll-cycle')
    ) {
      await new Promise((r) => setTimeout(r, routeWaitMs(route)));
      assert.ok(
        logs.some((l) => l.includes('no productUrl in settings')),
        `FIX-3 WM-4: /qp without monitor must warn about missing productUrl on ${url} before cross live poll, got: ${logs.slice(0, 10).join(' | ') || '(none)'}`
      );
      assert.ok(
        logs.some((l) => l.includes('/qp waiting room detected')),
        `FIX-3 WM-4: expected /qp waiting room log on ${url} before cross live poll`
      );
    }

    if (
      route.invariants?.includes('wm4-qp-cross-live-poll-cycle') ||
      route.invariants?.includes('wm4-checkout-cross-live-poll-cycle')
    ) {
      await assertWm4CrossLivePollCycle(popup, route, page, port, logs);
    }

    if (route.invariants?.includes('wm5-checkout-spa-live-poll-cycle')) {
      await assertWm5CheckoutSpaLivePollCycle(popup, route, page, port, logs);
    }

    if (
      route.invariants?.includes('wm5-sacred-repeated-nav-failed') &&
      !route.invariants?.includes('wm5-pre-timeout-live-poll-cycle')
    ) {
      await assertWm5SacredRepeatedNavFailed(popup, route, port);
    }

    await new Promise((r) => setTimeout(r, routeWaitMs(route)));

    // WM-5: stop background poll before poll-recovery asserts so a live monitor
    // cannot navigate the open tab (checkout SPA / cross-page queue) after timeout.
    if (route.invariants?.includes('wm5-poll-recovery-rearm')) {
      await sendBg(popup, { type: 'STOP_MONITOR' });
      await new Promise((r) => setTimeout(r, 300));
    }

    // SC-6 / WM-6 / TGT-4: cross-page cart, signin, or review — tab on /cart/*, /checkout/signin-gate-cross, or /checkout/review-cross while monitor keys a product URL.
    if (
      (route.invariants?.includes('sc6-poll-recovery-rearm') ||
        route.invariants?.includes('sc3-poll-recovery-rearm') ||
        route.invariants?.includes('sc2-cart-poll-recovery-rearm') ||
        route.invariants?.includes('wm6-poll-recovery-rearm') ||
        (route.invariants?.includes('tgt-poll-recovery-rearm') &&
          (route.invariants?.includes('tgt-signin-live-poll-cycle') ||
            route.invariants?.includes('tgt4-live-poll-cycle') ||
            route.invariants?.includes('tgt-cart-live-poll-cycle') ||
            route.invariants?.includes('tgt4-checkout-spa-live-poll-cycle'))) ||
        (route.invariants?.includes('sc4-poll-recovery-rearm') &&
          route.invariants?.includes('sc4-live-poll-cycle'))) &&
      route.monitorProductPath &&
      route.path !== route.monitorProductPath
    ) {
      await sendBg(popup, { type: 'STOP_MONITOR' });
      await new Promise((r) => setTimeout(r, 300));
    }

    assert.ok(
      logs.some((l) => l.includes(route.initLog)),
      `FIX-2 ${route.journey}: expected ${route.initLog} on ${url}, got: ${logs.slice(0, 5).join(' | ') || '(none)'}`
    );

    if (route.host.includes('samsclub')) {
      assert.ok(
        logs.some((l) => l.includes('samsclub')),
        `FIX-2 ${route.journey}: expected samsclub retailer in init log`
      );
    }

    if (route.invariants?.length) {
      invariantRoutes += 1;
      await assertRouteInvariants(popup, route, logs, page, port);
    }

    await page.close();
  }

  console.log(
    `fixture-e2e PASS (FIX-2 + FIX-3): ${FIXTURE_E2E_ROUTES.length} retailer fixture pages — init + ${invariantRoutes} invariant routes`
  );
}

let fixtureE2eFailed = false;

main()
  .catch((err) => {
    console.error('fixture-e2e FAIL:', err);
    fixtureE2eFailed = true;
  })
  .finally(async () => {
    if (browser) await browser.close().catch(() => {});
    if (fixtureServer) await fixtureServer.close().catch(() => {});
    await rmProfileDir(userDataDir);
    if (fixtureE2eFailed) process.exit(1);
  });
