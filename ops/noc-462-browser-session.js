const fs = require('fs');

const controlled = require('./verify-controlled-identities.js');

const frontendUrl = (process.env.FRONTEND_URL || 'https://nightlamp-frontend.onrender.com').replace(/\/+$/, '');
const frontendOrigin = new URL(frontendUrl).origin;
const backendUrl = (process.env.NIGHTLAMP_API || 'https://nightlamp-api.onrender.com').replace(/\/+$/, '');
const resultFile = process.env.RESULT_FILE || '/tmp/noc-462-browser-session.json';
const chromePath = process.env.CHROME_PATH || '';
const routeTimeoutMs = Number(process.env.ROUTE_TIMEOUT_MS || 45000);
const settleMs = Number(process.env.SETTLE_MS || 3000);
const observationWindowMs = Number(process.env.OBSERVATION_WINDOW_MS || 6000);
const clerkHostSuffix = '.clerk.accounts.dev';

const chromeCandidates = [
  chromePath,
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/opt/google/chrome/chrome',
].filter(Boolean);

const routes = ['/dashboard', '/dashboard/playbooks', '/dashboard/approvals', '/dashboard/billing'];

const report = {
  generatedAt: new Date().toISOString(),
  frontendUrl,
  backendUrl,
  runId: process.env.GITHUB_RUN_ID ? String(process.env.GITHUB_RUN_ID) : null,
  spike: { status: 'not-run' },
  identity: {},
  principals: [],
  teamlessDashboard: null,
  cleanup: { status: 'not-run', complete: false },
  diagnostics: [],
  failures: [],
  valuesIncluded: false,
  bodiesIncluded: false,
};

function scrub(value) {
  return String(value === undefined || value === null ? '' : value)
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '<email>')
    .replace(/user_[A-Za-z0-9]+/g, '<clerk-user>')
    .replace(/sess_[A-Za-z0-9]+/g, '<clerk-session>')
    .replace(/sia_[A-Za-z0-9]+/g, '<sign-in-attempt>')
    .replace(/org_[A-Za-z0-9]+/g, '<clerk-org>')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<id>')
    .replace(/controlled-[a-z]+-\d+/g, '<controlled>')
    .replace(/\b[a-z][a-z0-9]*_[A-Za-z0-9]{6,}\b/g, '<id>')
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer <token>')
    .replace(/eyJ[A-Za-z0-9._-]{20,}/g, '<jwt>')
    .replace(/https?:\/\/[^\s"']+/g, (match) => {
      try {
        return new URL(match).origin + new URL(match).pathname;
      } catch (error) {
        return '<url>';
      }
    });
}

function log(line) {
  const safe = scrub(line);
  report.diagnostics.push(safe);
  console.log(safe);
}

function recordFailure(stage, detail) {
  const entry = { stage, detail: scrub(detail) };
  report.failures.push(entry);
  log(`FAILURE ${stage}: ${entry.detail}`);
  return entry;
}

function requirePuppeteer() {
  const candidates = [];
  if (process.env.PUPPETEER_CORE_PATH) candidates.push(process.env.PUPPETEER_CORE_PATH);
  candidates.push('puppeteer-core');
  let lastError = null;
  for (const candidate of candidates) {
    try {
      return require(candidate);
    } catch (error) {
      lastError = error;
    }
  }
  throw new Error(`the browser driver could not be loaded: ${lastError && lastError.message ? lastError.message : 'no candidate module resolved'}`);
}

function resolveChrome() {
  for (const candidate of chromeCandidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return chromeCandidates[0] || '/usr/bin/google-chrome';
}

async function readDomState(page) {
  return await page.evaluate(() => {
    const textOf = (element) => (element && element.textContent ? element.textContent.trim() : '');
    const bodyText = document.body ? document.body.innerText : '';
    const stepMatch = bodyText.match(/Step\s+\d+\s+of\s+\d+/);
    const readerTypes = ['QUESTION', 'INFO', 'ACTION', 'CHECK', 'BRANCH', 'RESOLUTION'];
    const readerBadges = new Set();
    for (const node of Array.from(document.querySelectorAll('span, div, p, h3, h4'))) {
      const value = textOf(node);
      if (readerTypes.includes(value)) readerBadges.add(value);
    }
    const errorTexts = Array.from(document.querySelectorAll('.text-destructive'))
      .filter((node) => !node.classList.contains('text-destructive-foreground'))
      .map(textOf)
      .filter(Boolean);
    return {
      skeletons: document.querySelectorAll('.animate-pulse').length,
      spinners: document.querySelectorAll('.animate-spin').length,
      busy: document.querySelectorAll('[aria-busy="true"]').length,
      errorTexts,
      emptyTitles: Array.from(document.querySelectorAll('div.py-12 h3')).map(textOf).filter(Boolean),
      tableRows: document.querySelectorAll('table tbody tr').length,
      headings: Array.from(document.querySelectorAll('h1')).map(textOf).filter(Boolean),
      playbookLinks: document.querySelectorAll('a[href^="/dashboard/playbooks/"]').length,
      readerBadges: Array.from(readerBadges),
      progressBars: document.querySelectorAll('[role="progressbar"]').length,
      progressValue: document.querySelector('[role="progressbar"]')
        ? document.querySelector('[role="progressbar"]').getAttribute('aria-valuenow')
        : null,
      stepCounter: stepMatch ? stepMatch[0] : null,
      bodyLength: bodyText.length,
    };
  });
}

function stateSignals(dom, route) {
  const signals = {
    loading: dom.skeletons > 0 || dom.busy > 0 || dom.spinners > 0,
    error: dom.errorTexts.length > 0,
    pending: route === '/dashboard/approvals' && dom.tableRows > 0,
    empty: dom.emptyTitles.length > 0,
    rendered: dom.headings.length > 0 || dom.tableRows > 0 || dom.bodyLength > 0,
  };
  let primary = 'rendered';
  if (signals.loading) primary = 'loading';
  else if (signals.error) primary = 'error';
  else if (signals.pending) primary = 'pending';
  else if (signals.empty) primary = 'empty';
  else if (signals.rendered) primary = 'rendered';
  return { signals, primary };
}

function staticPrefix(value) {
  const text = scrub(value);
  const cut = text.indexOf(':');
  return (cut > 0 ? text.slice(0, cut) : text).slice(0, 140);
}

function collectTrpcCodes(payload, sink) {
  const visit = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      node.forEach(visit);
      return;
    }
    const errorNode = node.error || (node.json && node.json.error);
    if (errorNode) {
      const json = errorNode.json || errorNode;
      const code = (json.data && json.data.code) || json.code;
      if (typeof code === 'string') sink.trpcErrorCodes.push(code);
    }
    for (const value of Object.values(node)) visit(value);
  };
  visit(payload);
}

async function handleResponse(response, sink) {
  let parsed;
  try {
    parsed = new URL(response.url());
  } catch (error) {
    return;
  }
  const status = response.status();
  const isFrontendApi = parsed.origin === frontendOrigin && parsed.pathname.startsWith('/api/');
  const isClerk = parsed.hostname.endsWith(clerkHostSuffix);

  if (isFrontendApi) {
    sink.apiRequests.push({ path: parsed.pathname, status });
    let payload = null;
    try {
      payload = await response.json();
    } catch (error) {
      payload = null;
    }
    if (payload) collectTrpcCodes(payload, sink);
    if (status >= 400) {
      let code = null;
      if (payload && payload.error && payload.error.data && typeof payload.error.data.code === 'string') {
        code = payload.error.data.code;
      } else if (payload && payload.error && payload.error.json && payload.error.json.data
        && typeof payload.error.json.data.code === 'string') {
        code = payload.error.json.data.code;
      } else if (payload && typeof payload.code === 'string') {
        code = payload.code;
      }
      sink.apiFailures.push({ path: parsed.pathname, status, code });
    }
    return;
  }

  if (isClerk) {
    let codes = [];
    let clerkStatus = null;
    try {
      const body = await response.json();
      if (body && Array.isArray(body.errors)) {
        codes = body.errors
          .map((entry) => (entry && typeof entry.code === 'string' ? entry.code : null))
          .filter(Boolean)
          .slice(0, 4);
      }
      if (body && typeof body.status === 'string') clerkStatus = body.status;
    } catch (error) {
      codes = [];
    }
    if (status >= 400 || codes.length > 0 || clerkStatus) {
      sink.clerkFailures.push({ path: scrub(parsed.pathname), status, codes, clerkStatus });
    }
  }
}

function newSink() {
  return {
    apiRequests: [],
    apiFailures: [],
    trpcErrorCodes: [],
    clerkFailures: [],
    consoleErrors: [],
    pageErrors: [],
  };
}

async function contextCookies(context) {
  try {
    if (typeof context.cookies === 'function') return await context.cookies();
    const pages = await context.pages();
    if (pages.length > 0 && typeof pages[0].cookies === 'function') return await pages[0].cookies();
  } catch (error) {
    return [];
  }
  return [];
}

async function setCookies(context, cookies) {
  if (typeof context.setCookie === 'function') {
    await context.setCookie(...cookies);
    return;
  }
  const pages = await context.pages();
  if (pages.length > 0 && typeof pages[0].setCookie === 'function') {
    await pages[0].setCookie(...cookies);
  }
}

async function setSessionCookies(context, token, suffix) {
  const names = ['__session'];
  if (suffix) names.push(`__session_${suffix}`);
  const cookies = names.map((name) => ({
    url: `${frontendUrl}/`,
    name,
    value: token,
    path: '/',
    secure: true,
    httpOnly: false,
    sameSite: 'Lax',
  }));
  await setCookies(context, cookies);
  return names;
}

async function setClientUatCookies(context, suffix) {
  const stamp = String(Date.now());
  const names = ['__client_uat'];
  if (suffix) names.push(`__client_uat_${suffix}`);
  const cookies = names.map((name) => ({
    url: `${frontendUrl}/`,
    name,
    value: stamp,
    path: '/',
    secure: true,
    httpOnly: false,
    sameSite: 'Strict',
  }));
  await setCookies(context, cookies);
  return names;
}

async function discoverCookieSuffix(context) {
  const cookies = await contextCookies(context);
  for (const cookie of cookies) {
    if (cookie.name.startsWith('__client_uat_')) {
      return cookie.name.slice('__client_uat_'.length);
    }
  }
  return null;
}

async function evaluateSignedIn(page) {
  return await page.evaluate(async () => {
    try {
      const clerk = window.Clerk;
      if (!clerk) return { tokenObtained: false, reason: 'the Clerk client is not present on the page' };
      if (!clerk.session) return { tokenObtained: false, reason: 'the Clerk client reports no session' };
      const token = await clerk.session.getToken({ skipCache: true });
      if (typeof token === 'string' && token.length > 0) {
        return { tokenObtained: true, reason: 'the client session issued a token' };
      }
      return { tokenObtained: false, reason: 'the client session issued no token' };
    } catch (error) {
      return { tokenObtained: false, reason: `the client session token call failed: ${error && error.message ? error.message : 'unknown error'}` };
    }
  });
}

async function visitRoute(page, route) {
  const sink = newSink();
  const onResponse = (response) => {
    handleResponse(response, sink).catch(() => {});
  };
  const onConsole = (message) => {
    if (message.type() === 'error') {
      sink.consoleErrors.push(staticPrefix(message.text()).slice(0, 160));
    }
  };
  const onPageError = (error) => {
    sink.pageErrors.push(staticPrefix(error && error.message ? error.message : String(error)).slice(0, 160));
  };
  page.on('response', onResponse);
  page.on('console', onConsole);
  page.on('pageerror', onPageError);

  let navigationStatus = null;
  let finalPath = null;
  let finalHost = null;
  let finalQueryKeys = [];
  let navigationError = null;
  try {
    const response = await page.goto(`${frontendUrl}${route}`, { waitUntil: 'domcontentloaded', timeout: routeTimeoutMs });
    navigationStatus = response ? response.status() : null;
  } catch (error) {
    navigationError = staticPrefix(error && error.message ? error.message : 'the navigation failed');
  }

  await new Promise((resolve) => setTimeout(resolve, settleMs));
  const first = await readDomState(page);
  try {
    const finalUrl = new URL(page.url());
    finalPath = finalUrl.pathname;
    finalHost = finalUrl.host;
    finalQueryKeys = Array.from(finalUrl.searchParams.keys()).sort();
  } catch (error) {
    finalPath = null;
    finalHost = null;
  }

  await new Promise((resolve) => setTimeout(resolve, observationWindowMs));
  const second = await readDomState(page);

  page.off('response', onResponse);
  page.off('console', onConsole);
  page.off('pageerror', onPageError);

  const classified = stateSignals(second, route);
  const perpetualLoading = first.skeletons > 0 && second.skeletons > 0;

  const entry = {
    path: route,
    navigationStatus,
    finalPath,
    finalHost,
    finalQueryKeys,
    navigationError,
    state: classified.primary,
    stateSignals: classified.signals,
    counts: {
      skeletons: second.skeletons,
      spinners: second.spinners,
      busy: second.busy,
      errorTexts: second.errorTexts.length,
      emptyTitles: second.emptyTitles.length,
      tableRows: second.tableRows,
    },
    headings: second.headings.slice(0, 3),
    errorMessages: second.errorTexts.map(staticPrefix).slice(0, 4),
    emptyTitles: second.emptyTitles.slice(0, 4),
    apiRequests: sink.apiRequests.slice(0, 24),
    apiFailures: sink.apiFailures.slice(0, 12),
    trpcErrorCodes: Array.from(new Set(sink.trpcErrorCodes)).slice(0, 12),
    api401Count: sink.apiFailures.filter((failure) => failure.status === 401).length,
    api5xxCount: sink.apiFailures.filter((failure) => failure.status >= 500).length,
    clerkFailures: sink.clerkFailures.slice(0, 8),
    consoleErrors: sink.consoleErrors.slice(0, 8),
    pageErrors: sink.pageErrors.slice(0, 4),
    perpetualLoading,
  };

  return { entry, dom: second };
}

async function gotoWithRetry(page, url) {
  const maxAttempts = 4;
  let status = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: routeTimeoutMs });
      status = response ? response.status() : null;
      if (status !== 503) return { status, attempts: attempt };
      log(`the frontend answered 503 on attempt ${attempt} (cold start), retrying`);
      await new Promise((resolve) => setTimeout(resolve, 12000));
    } catch (error) {
      log(`the navigation to ${new URL(url).pathname} failed on attempt ${attempt}: ${staticPrefix(error && error.message ? error.message : 'unknown error')}`);
      await new Promise((resolve) => setTimeout(resolve, 8000));
    }
  }
  return { status, attempts: maxAttempts };
}

async function waitForClerkClient(page, timeoutMs) {
  try {
    await page.waitForFunction(() => Boolean(window.Clerk), { timeout: timeoutMs });
    return true;
  } catch (error) {
    return false;
  }
}

async function openPlaybookEntry(page) {
  const dom = await readDomState(page);
  if (dom.playbookLinks === 0) {
    return {
      entryOpened: false,
      reason: 'the server returned no playbook entry to open for the controlled team',
      readerStepTypes: [],
      missingStepTypes: ['QUESTION', 'INFO', 'ACTION'],
      progressState: null,
      progressBars: 0,
      progressValue: null,
      readerErrors: [],
    };
  }

  const link = await page.$('a[href^="/dashboard/playbooks/"]');
  let opened = false;
  if (link) {
    try {
      await link.click();
      await new Promise((resolve) => setTimeout(resolve, settleMs + 1500));
      opened = true;
    } catch (error) {
      opened = false;
    }
  }

  const reader = await readDomState(page);
  const missing = ['QUESTION', 'INFO', 'ACTION'].filter((type) => !reader.readerBadges.includes(type));
  return {
    entryOpened: opened,
    reason: opened ? 'a server entry was opened' : 'the entry link could not be opened',
    readerStepTypes: reader.readerBadges,
    missingStepTypes: missing,
    progressState: reader.stepCounter,
    progressBars: reader.progressBars,
    progressValue: reader.progressValue,
    readerErrors: reader.errorTexts.map(staticPrefix),
  };
}

async function clickBillingPortal(page) {
  const handles = await page.$$('button');
  let target = null;
  for (const handle of handles) {
    const text = await handle.evaluate((element) => (element.textContent || '').trim());
    if (/manage billing|open customer portal|customer portal|billing portal/i.test(text)) {
      target = handle;
      break;
    }
  }

  if (!target) {
    return {
      controlFound: false,
      outcome: 'the portal control is not rendered',
      reachedHost: null,
      message: null,
    };
  }

  await target.click();
  await new Promise((resolve) => setTimeout(resolve, settleMs + 2000));

  const context = page.context();
  const pages = await context.pages();
  let reachedHost = null;
  for (const other of pages) {
    try {
      const url = new URL(other.url());
      if (url.origin !== frontendOrigin) {
        reachedHost = url.host;
        break;
      }
    } catch (error) {
      continue;
    }
  }

  const toast = await page.evaluate(() => {
    const nodes = Array.from(document.querySelectorAll('[data-sonner-toast]'));
    const texts = nodes.map((node) => (node.textContent || '').trim()).filter(Boolean);
    return texts.length > 0 ? texts[0].slice(0, 160) : null;
  });

  let outcome = 'no portal host was reached';
  if (reachedHost) outcome = `the portal control reached ${reachedHost}`;
  else if (toast) outcome = 'the portal control was refused in the page';
  else outcome = 'the portal control produced no visible result';

  return { controlFound: true, outcome, reachedHost, message: toast ? staticPrefix(toast) : null };
}

async function readVisibleMessages(page) {
  return await page.evaluate(() => {
    const textOf = (element) => (element.textContent ? element.textContent.trim() : '');
    const selectors = ['[role="alert"]', '.text-destructive', '[data-error-message]', 'form p'];
    const messages = [];
    for (const selector of selectors) {
      for (const node of Array.from(document.querySelectorAll(selector))) {
        const value = textOf(node);
        if (value && value.length < 220) messages.push(value);
      }
    }
    const bodyText = document.body ? document.body.innerText.replace(/\s+/g, ' ').trim() : '';
    return { messages: Array.from(new Set(messages)).slice(0, 5), bodyExcerpt: bodyText.slice(0, 260) };
  });
}

async function submitVisibleForm(page) {
  const handles = await page.$$('button');
  let fallback = null;
  for (const handle of handles) {
    const text = await handle.evaluate((element) => (element.textContent || '').trim());
    const type = await handle.evaluate((element) => (element.getAttribute('type') || '').toLowerCase());
    if (/google|apple|github|linkedin|microsoft|msa|facebook|oauth|sign in with|continue with/i.test(text)) continue;
    if (type === 'submit') {
      try {
        await handle.click();
        return `clicked:${text ? text.slice(0, 40) : 'submit'}`;
      } catch (error) {
        continue;
      }
    }
    if (/^(continue|next|sign in|log in)$/i.test(text)) fallback = handle;
  }
  if (fallback) {
    try {
      await fallback.click();
      return 'clicked:the primary control';
    } catch (error) {
      return 'the primary control could not be clicked';
    }
  }
  return 'no submit control was rendered';
}

async function fillField(page, selector, value) {
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const handle = await page.waitForSelector(selector, { timeout: 15000 }).catch(() => null);
    if (!handle) {
      await new Promise((resolve) => setTimeout(resolve, 1000));
      continue;
    }
    await new Promise((resolve) => setTimeout(resolve, 700));
    try {
      await handle.click({ clickCount: 3 });
      await page.keyboard.down('Control');
      await page.keyboard.press('KeyA');
      await page.keyboard.up('Control');
      await handle.type(value, { delay: 15 });
      const length = await handle.evaluate((element) => (element.value || '').length);
      if (length > 0) return { filled: true, length };
    } catch (error) {
      continue;
    }
    await new Promise((resolve) => setTimeout(resolve, 800));
  }
  return { filled: false, length: 0 };
}

async function clickResendControl(page) {
  const handles = await page.$$('button, a');
  for (const handle of handles) {
    const text = await handle.evaluate((element) => (element.textContent || '').trim());
    if (/resend/i.test(text)) {
      try {
        await handle.click();
        await new Promise((resolve) => setTimeout(resolve, 3000));
        return `clicked:${text.slice(0, 40)}`;
      } catch (error) {
        return 'the resend control could not be clicked';
      }
    }
  }
  return 'no resend control was rendered';
}

async function signInWithPassword(page, identity) {
  await page.goto(`${frontendUrl}/sign-in`, { waitUntil: 'domcontentloaded', timeout: routeTimeoutMs });
  await new Promise((resolve) => setTimeout(resolve, settleMs + 2000));

  const identifierFill = await fillField(page, 'input[name="identifier"]', identity.email);
  if (!identifierFill.filled) {
    const visible = await readVisibleMessages(page);
    return {
      completed: false,
      stage: 'identifier-field',
      detail: 'the sign-in form did not accept the controlled email',
      visibleMessages: visible.messages.map(staticPrefix),
      bodyExcerpt: staticPrefix(visible.bodyExcerpt),
    };
  }
  await page.keyboard.press('Enter');

  const passwordFill = await fillField(page, 'input[name="password"]', identity.password);
  if (!passwordFill.filled) {
    const visible = await readVisibleMessages(page);
    return {
      completed: false,
      stage: 'password-field',
      detail: 'the sign-in form did not accept the controlled password',
      visibleMessages: visible.messages.map(staticPrefix),
      bodyExcerpt: staticPrefix(visible.bodyExcerpt),
    };
  }
  await page.keyboard.press('Enter');
  await new Promise((resolve) => setTimeout(resolve, settleMs + 4000));

  let path = new URL(page.url()).pathname;
  let visible = await readVisibleMessages(page);
  let submitResult = 'pressed enter in the password field';

  if (path.includes('factor-two')) {
    submitResult = await submitVisibleForm(page);
    await new Promise((resolve) => setTimeout(resolve, settleMs + 4000));
    path = new URL(page.url()).pathname;
    visible = await readVisibleMessages(page);
  }

  if (path.includes('factor-two')) {
    const resend = await clickResendControl(page);
    const afterResend = await readVisibleMessages(page);
    return {
      completed: false,
      stage: 'factor-two',
      detail: `the sign-in remained on the factor-two step (${submitResult})`,
      codeDeliveryAttempt: resend,
      visibleMessages: afterResend.messages.map(staticPrefix),
      bodyExcerpt: staticPrefix(afterResend.bodyExcerpt),
    };
  }

  return {
    completed: true,
    stage: 'submitted',
    detail: `the sign-in form was submitted (${submitResult}) and the browser ended on ${path}`,
    visibleMessages: visible.messages.map(staticPrefix),
    bodyExcerpt: staticPrefix(visible.bodyExcerpt),
  };
}

async function attemptStrategy(browser, role, identity, strategy) {
  const context = typeof browser.createBrowserContext === 'function'
    ? await browser.createBrowserContext()
    : await browser.createIncognitoBrowserContext();
  const page = await context.newPage();
  page.setDefaultTimeout(routeTimeoutMs);
  page.setDefaultNavigationTimeout(routeTimeoutMs);

  const sink = newSink();
  const onResponse = (response) => {
    handleResponse(response, sink).catch(() => {});
  };
  const onConsole = (message) => {
    if (message.type() === 'error') {
      sink.consoleErrors.push(staticPrefix(message.text()).slice(0, 160));
    }
  };
  page.on('response', onResponse);
  page.on('console', onConsole);

  const attempt = {
    strategy: strategy.name,
    signedIn: false,
    navigationStatus: null,
    finalPath: null,
    finalHost: null,
    finalQueryKeys: [],
    navigationError: null,
    tokenObtained: false,
    reason: 'the attempt was never started',
    signInPageStatus: null,
    clerkClientPresent: false,
    cookieNamesObserved: [],
    cookieNamesAfter: [],
    cookieNamesSet: [],
    suffixDiscovered: false,
    sessionCookieClearedByServer: null,
    extraHeaderUsed: null,
    serverRenderedProtectedRoute: null,
    clerkFailures: [],
    apiFailures: [],
    trpcErrorCodes: [],
    consoleErrors: [],
    signIn: null,
  };

  try {
    const warm = await gotoWithRetry(page, `${frontendUrl}/sign-in`);
    attempt.signInPageStatus = warm.status;
    attempt.clerkClientPresent = await waitForClerkClient(page, 25000);
    await new Promise((resolve) => setTimeout(resolve, settleMs));

    const observed = await contextCookies(context);
    attempt.cookieNamesObserved = Array.from(new Set(observed.map((cookie) => cookie.name))).sort();
    const suffix = await discoverCookieSuffix(context);
    attempt.suffixDiscovered = Boolean(suffix);

    if (strategy.name === 'browser-password-sign-in') {
      attempt.signIn = await signInWithPassword(page, identity);
    } else if (strategy.name === 'bearer-header') {
      if (typeof context.setExtraHTTPHeaders === 'function') {
        await context.setExtraHTTPHeaders({ Authorization: `Bearer ${identity.token}` });
      } else {
        await page.setExtraHTTPHeaders({ Authorization: `Bearer ${identity.token}` });
      }
      attempt.extraHeaderUsed = 'authorization-bearer';
    } else {
      attempt.cookieNamesSet = await setSessionCookies(context, identity.token, suffix);
      if (strategy.name === 'session-cookie-refreshed-client-uat') {
        attempt.cookieNamesSet = attempt.cookieNamesSet.concat(await setClientUatCookies(context, suffix));
      }
    }

    const visited = await visitRoute(page, '/dashboard');
    const signedInState = await evaluateSignedIn(page);

    attempt.navigationStatus = visited.entry.navigationStatus;
    attempt.finalPath = visited.entry.finalPath;
    attempt.finalHost = visited.entry.finalHost;
    attempt.navigationError = visited.entry.navigationError;
    attempt.finalQueryKeys = visited.entry.finalQueryKeys;
    attempt.tokenObtained = signedInState.tokenObtained;
    attempt.reason = staticPrefix(signedInState.reason);
    attempt.clerkFailures = visited.entry.clerkFailures.concat(sink.clerkFailures).slice(0, 8);
    attempt.apiFailures = visited.entry.apiFailures.slice(0, 8);
    attempt.trpcErrorCodes = visited.entry.trpcErrorCodes;
    attempt.consoleErrors = visited.entry.consoleErrors.concat(sink.consoleErrors).slice(0, 6);

    const after = await contextCookies(context);
    attempt.cookieNamesAfter = Array.from(new Set(after.map((cookie) => cookie.name))).sort();
    if (attempt.cookieNamesSet.includes('__session')) {
      attempt.sessionCookieClearedByServer = !attempt.cookieNamesAfter.includes('__session');
    }

    attempt.serverRenderedProtectedRoute = visited.entry.navigationStatus === 200
      && visited.entry.finalPath === '/dashboard';
    attempt.signedIn = Boolean(signedInState.tokenObtained)
      && visited.entry.navigationStatus === 200
      && visited.entry.finalPath === '/dashboard';
  } catch (error) {
    attempt.reason = staticPrefix(error && error.message ? error.message : 'the attempt failed');
  } finally {
    try {
      await context.close();
    } catch (error) {
      recordFailure('cleanup', `the ${role} browser context did not close: ${error && error.message ? error.message : 'unknown error'}`);
    }
  }

  return attempt;
}

async function establishSession(browser, role, identity) {
  const strategies = [
    { name: 'browser-password-sign-in' },
    { name: 'session-cookie' },
    { name: 'session-cookie-refreshed-client-uat' },
    { name: 'bearer-header' },
  ];

  const attempts = [];
  for (const strategy of strategies) {
    const attempt = await attemptStrategy(browser, role, identity, strategy);
    attempts.push(attempt);
    log(`the ${role} principal tried ${strategy.name}: signed in ${attempt.signedIn ? 'yes' : 'no'} (${attempt.reason})`);
    if (attempt.signedIn) {
      return { signedIn: true, strategy: strategy.name, attempts };
    }
  }

  return { signedIn: false, strategy: null, attempts };
}

async function runPrincipal(browser, role, identity) {
  const principal = { role, signedIn: false, strategy: null, sessionAttempts: [], routes: {}, cleanupNote: null };

  const session = await establishSession(browser, role, identity);
  principal.sessionAttempts = session.attempts;
  principal.strategy = session.strategy;
  principal.signedIn = session.signedIn;

  if (!principal.signedIn) {
    recordFailure('spike', `the ${role} principal stayed signed out after ${session.attempts.length} strategies`);
    for (const route of routes) {
      principal.routes[route] = { path: route, skipped: 'the principal was not signed in' };
    }
    return principal;
  }

  const context = typeof browser.createBrowserContext === 'function'
    ? await browser.createBrowserContext()
    : await browser.createIncognitoBrowserContext();
  const page = await context.newPage();
  page.setDefaultTimeout(routeTimeoutMs);
  page.setDefaultNavigationTimeout(routeTimeoutMs);

  try {
    if (principal.strategy === 'browser-password-sign-in') {
      const signedIn = await signInWithPassword(page, identity);
      principal.sessionNote = staticPrefix(signedIn.detail);
      await new Promise((resolve) => setTimeout(resolve, settleMs));
    } else {
      await gotoWithRetry(page, `${frontendUrl}/sign-in`);
      await new Promise((resolve) => setTimeout(resolve, settleMs));
      const suffix = await discoverCookieSuffix(context);
      await setSessionCookies(context, identity.token, suffix);
      if (principal.strategy === 'session-cookie-refreshed-client-uat') {
        await setClientUatCookies(context, suffix);
      }
    }

    for (const route of routes) {
      const result = await visitRoute(page, route);
      principal.routes[route] = result.entry;
      if (route === '/dashboard/playbooks') {
        principal.playbookReader = await openPlaybookEntry(page);
      }
      if (route === '/dashboard/billing') {
        principal.billingPortal = await clickBillingPortal(page);
      }
    }
  } catch (error) {
    recordFailure('matrix', `the ${role} principal failed: ${error && error.message ? error.message : 'unknown error'}`);
  } finally {
    try {
      await context.close();
    } catch (error) {
      recordFailure('cleanup', `the ${role} browser context did not close: ${error && error.message ? error.message : 'unknown error'}`);
    }
  }

  return principal;
}

async function deleteTeamWithStatus(ownerToken, teamId) {
  const response = await fetch(`${backendUrl}/api/teams/${teamId}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${ownerToken}` },
  });
  return { status: response.status, ok: response.status >= 200 && response.status < 300 };
}

async function cleanup(team, identities, ownerIdentity, ownerSession) {
  const summary = {
    status: 'complete',
    teamDeleted: false,
    teamDeleteStatus: null,
    sessionsRevoked: 0,
    usersDeleted: 0,
    usersExpected: identities.filter((identity) => identity && identity.userId).length,
    complete: false,
  };

  if (team && team.teamId && ownerIdentity && ownerIdentity.userId) {
    await controlled.revokeSession(ownerIdentity.userId);
    const fresh = await controlled.mintAndRevokeSession(ownerIdentity.userId, 'owner-cleanup');
    const token = fresh ? fresh.token : (ownerSession ? ownerSession.token : null);
    if (token) {
      const result = await deleteTeamWithStatus(token, team.teamId);
      summary.teamDeleted = result.ok;
      summary.teamDeleteStatus = result.status;
    }
  }

  const revoked = await controlled.revokeAllSessions();
  summary.sessionsRevoked = typeof revoked === 'number' ? revoked : 0;

  for (const identity of identities) {
    if (!identity || !identity.userId) continue;
    const deleted = await controlled.deleteControlledOwner(identity.userId);
    if (deleted) summary.usersDeleted += 1;
  }

  summary.complete = summary.teamDeleted && summary.usersDeleted === summary.usersExpected && summary.usersExpected > 0;
  if (!summary.complete) {
    if (summary.usersExpected === 0 && !team) {
      summary.status = 'not-required';
      summary.complete = true;
      return summary;
    }
    summary.status = 'incomplete';
    recordFailure('cleanup', `the cleanup did not finish: team ${summary.teamDeleted ? 'deleted' : 'kept'} (status ${summary.teamDeleteStatus}), users deleted ${summary.usersDeleted}/${summary.usersExpected}`);
  }
  return summary;
}

async function run() {
  const environmentReady = await controlled.fetchFrontendEnv();
  if (!environmentReady) {
    report.spike = {
      status: 'failed',
      stage: 'environment',
      detail: scrub(controlled.report.error || 'the frontend environment could not be read'),
    };
    return;
  }

  const owner = await controlled.createControlledUser('owner');
  const member = await controlled.createControlledUser('member');
  const teamless = await controlled.createControlledUser('teamless');
  const identities = [owner, member, teamless].filter(Boolean);

  if (identities.length !== 3) {
    report.spike = {
      status: 'failed',
      stage: 'identity',
      detail: 'the controlled identities could not be created',
    };
    report.cleanup = await cleanup(null, identities, null, null);
    return;
  }

  const ownerSession = await controlled.mintAndRevokeSession(owner.userId, 'owner');
  const memberSession = await controlled.mintAndRevokeSession(member.userId, 'member');
  const teamlessSession = await controlled.mintAndRevokeSession(teamless.userId, 'teamless');
  if (!ownerSession || !memberSession || !teamlessSession) {
    report.spike = {
      status: 'failed',
      stage: 'session',
      detail: 'the controlled sessions could not be minted',
    };
    report.cleanup = await cleanup(null, identities, owner, ownerSession);
    return;
  }

  const team = await controlled.createTestTeam(ownerSession.token);
  let memberJoined = { joined: false, userId: null };
  if (team && team.teamId) {
    memberJoined = await controlled.inviteAndAcceptMember(
      ownerSession.token,
      memberSession.token,
      team.teamId,
      member.email,
      member.userId,
    );
  }

  report.identity = {
    controlledUsersCreated: identities.length,
    testTeamCreated: Boolean(team && team.teamId),
    teamOwnerBoundToToken: Boolean(team && team.ownerBoundToToken),
    memberJoinedViaInvitation: Boolean(memberJoined && memberJoined.joined),
    sessionTokenClaimNames: Object.keys(ownerSession.claims || {}).sort(),
    sessionTokenHasAzp: Boolean(ownerSession.claims && ownerSession.claims.azp),
    sessionTokenHasOaz: Boolean(ownerSession.claims && ownerSession.claims.oaz),
    sessionTokenHasSid: Boolean(ownerSession.claims && ownerSession.claims.sid),
    sessionTokenHasSub: Boolean(ownerSession.claims && ownerSession.claims.sub),
    controlledUserCreateStatus: controlled.report.identity.controlledUserCreateStatus || null,
    controlledPasswordSetStatus: controlled.report.identity.controlledPasswordSetStatus || null,
  };

  const identitiesWithTokens = [
    { ...owner, token: ownerSession.token },
    { ...member, token: memberSession.token },
    { ...teamless, token: teamlessSession.token },
  ];

  const puppeteer = requirePuppeteer();
  const executablePath = resolveChrome();
  if (!fs.existsSync(executablePath)) {
    report.spike = {
      status: 'failed',
      stage: 'browser',
      detail: `no Chrome binary was found at ${executablePath}`,
    };
    report.cleanup = await cleanup(team, identities, owner, ownerSession);
    return;
  }

  let browser = null;
  try {
    browser = await puppeteer.launch({
      executablePath,
      headless: true,
      args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'],
    });

    const ownerPrincipal = await runPrincipal(browser, 'owner', identitiesWithTokens[0]);
    report.principals.push(ownerPrincipal);

    const spikePassed = ownerPrincipal.signedIn;
    report.spike = {
      status: spikePassed ? 'passed' : 'failed',
      stage: 'browser-session',
      detail: spikePassed
        ? 'the serving frontend accepted a controlled Clerk session in the browser'
        : 'the serving frontend did not accept a controlled Clerk session in the browser',
      strategy: ownerPrincipal.strategy,
      navigationStatus: ownerPrincipal.sessionAttempts.length
        ? ownerPrincipal.sessionAttempts[ownerPrincipal.sessionAttempts.length - 1].navigationStatus
        : null,
      finalPath: ownerPrincipal.sessionAttempts.length
        ? ownerPrincipal.sessionAttempts[ownerPrincipal.sessionAttempts.length - 1].finalPath
        : null,
      tokenObtained: ownerPrincipal.sessionAttempts.length
        ? ownerPrincipal.sessionAttempts[ownerPrincipal.sessionAttempts.length - 1].tokenObtained
        : false,
      attempts: ownerPrincipal.sessionAttempts,
    };

    if (!spikePassed) {
      recordFailure('spike', report.spike.detail);
    } else {
      const memberPrincipal = await runPrincipal(browser, 'member', identitiesWithTokens[1]);
      report.principals.push(memberPrincipal);
      const teamlessPrincipal = await runPrincipal(browser, 'teamless', identitiesWithTokens[2]);
      report.principals.push(teamlessPrincipal);

      const teamlessRoute = teamlessPrincipal.routes['/dashboard'] || {};
      report.teamlessDashboard = {
        state: teamlessRoute.state || null,
        stateSignals: teamlessRoute.stateSignals || null,
        api401Count: teamlessRoute.api401Count || 0,
        api5xxCount: teamlessRoute.api5xxCount || 0,
        trpcErrorCodes: teamlessRoute.trpcErrorCodes || [],
        perpetualLoading: Boolean(teamlessRoute.perpetualLoading),
      };
    }
  } catch (error) {
    recordFailure('browser', `the browser run failed: ${error && error.message ? error.message : 'unknown error'}`);
    if (!report.spike || report.spike.status === 'not-run') {
      report.spike = {
        status: 'failed',
        stage: 'browser',
        detail: scrub(error && error.message ? error.message : 'unknown error'),
      };
    }
  } finally {
    if (browser) {
      try {
        await browser.close();
      } catch (error) {
        recordFailure('cleanup', 'the browser did not close cleanly');
      }
    }
  }

  report.cleanup = await cleanup(team, identities, owner, ownerSession);
}

async function main() {
  try {
    await run();
  } catch (error) {
    report.spike = report.spike && report.spike.status !== 'not-run'
      ? report.spike
      : { status: 'failed', stage: 'harness', detail: scrub(error && error.message ? error.message : 'unknown error') };
    recordFailure('harness', error && error.message ? error.message : 'unknown error');
    try {
      report.cleanup = await cleanup(null, [], null, null);
    } catch (cleanupError) {
      report.cleanup = { status: 'incomplete', complete: false };
    }
  }

  fs.writeFileSync(resultFile, JSON.stringify(report, null, 2));
  log(`the report was written to ${resultFile}`);
  log(`the spike status is ${report.spike.status}`);

  const failed = report.spike.status !== 'passed'
    || report.failures.length > 0
    || !report.cleanup.complete;
  if (failed) {
    process.exit(1);
  }
}

main();
