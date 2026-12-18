import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';

const require = createRequire(import.meta.url);
const ux = require('../src/ux.js');
const core = require('../src/state-core.cjs');
const pricing = require('../src/pricing.js');
const engine = require('../src/engine.js');
const scenario = require('../src/scenario.js');
const catalog = require('../src/catalog.js');

globalThis.CATALOG = catalog;

const luminance = hex => {
  const channels = hex.match(/../g).map(value => parseInt(value, 16) / 255)
    .map(value => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
};
const contrast = (foreground, background) => {
  const a = luminance(foreground), b = luminance(background);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
};
const gridColor = '6f6961'.match(/../g).map((value, index) => {
  const foreground = parseInt(value, 16);
  const background = parseInt('faf3e9'.match(/../g)[index], 16);
  return Math.round(foreground * 0.09 + background * 0.91).toString(16).padStart(2, '0');
}).join('');

test('save status distinguishes saving, saved, rejection, server and network failures', () => {
  assert.equal(ux.saveStatus({ type: 'local' }).message, 'Local only');
  assert.equal(ux.saveStatus({ type: 'saving' }).phase, 'saving');
  assert.equal(ux.saveStatus({ type: 'saved' }).message, 'All changes saved');
  assert.deepEqual(ux.saveStatus({ type: 'unsaved' }), {
    phase: 'unsaved', message: 'Unsaved changes', retryable: false
  });
  assert.deepEqual(ux.saveStatus({ type: 'rejected', message: 'bad scenario' }), {
    phase: 'error', message: 'Scenario not saved: bad scenario', retryable: false
  });
  assert.equal(ux.saveStatus({ type: 'http', status: 500 }).retryable, true);
  assert.equal(ux.saveStatus({ type: 'http', status: 400 }).retryable, false);
  assert.equal(ux.saveStatus({ type: 'network' }).retryable, true);
  assert.equal(ux.saveStatus({ type: 'disconnected' }).retryable, true);
  assert.equal(ux.saveStatus({ type: 'unavailable', status: 503 }).retryable, true);
});

test('tabs wrap with arrow keys and support Home and End', () => {
  const tabs = ['cost', 'components'];
  assert.equal(ux.nextTab('cost', 'ArrowRight', tabs), 'components');
  assert.equal(ux.nextTab('components', 'ArrowRight', tabs), 'cost');
  assert.equal(ux.nextTab('components', 'ArrowLeft', tabs), 'cost');
  assert.equal(ux.nextTab('components', 'Home', tabs), 'cost');
  assert.equal(ux.nextTab('cost', 'End', tabs), 'components');
  assert.equal(ux.nextTab('cost', 'Escape', tabs), 'cost');
});

test('decimal input parser accepts comma and dot decimals and rejects invalid or out-of-range values', () => {
  assert.equal(ux.parseDecimalInput(' 0,5 ', 0, 1), 0.5);
  assert.equal(ux.parseDecimalInput('0.5', 0, 1), 0.5);
  assert.equal(ux.parseDecimalInput('0', 0, 1), 0);
  assert.equal(ux.parseDecimalInput('1', 0, 1), 1);
  assert.equal(ux.parseDecimalInput('not a number', 0, 1), null);
  assert.equal(ux.parseDecimalInput('12px', 0, 20), null);
  assert.equal(ux.parseDecimalInput('1,2.3', 0, 20), null);
  assert.equal(ux.parseDecimalInput('', 0, 1), null);
  assert.equal(ux.parseDecimalInput('   ', 0, 1), null);
  assert.equal(ux.parseDecimalInput('-0.1', 0, 1), null);
  assert.equal(ux.parseDecimalInput('1.1', 0, 1), null);
});

test('user capacity splits current users into included and extra rows', () => {
  const result = {
    plan: 'paid', base: 5,
    lines: [{ id: 'workersRequests', label: 'Workers requests', used: 5000, included: 10000 }]
  };
  assert.equal(ux.userCapacity(result, { workersRequests: 0 }, 100), null);
  assert.deepEqual(ux.userCapacity(result, { workersRequests: 5000 }, 100), {
    base: 50, extra: 0, total: 50, label: 'Workers requests', limit: 10000
  });
  assert.deepEqual(ux.userCapacity({
    plan: 'paid', base: 5,
    lines: [{ id: 'workersRequests', label: 'Workers requests', used: 15000, included: 10000 }]
  }, { workersRequests: 15000 }, 100), {
    base: 100, extra: 50, total: 150, label: 'Workers requests', limit: 10000
  });
});

test('user capacity ignores Workers AI when it has the highest allowance ratio', () => {
  const result = {
    plan: 'paid', base: 5,
    lines: [
      { id: 'workersAiNeurons', label: 'Workers AI Neurons', used: 1000000, included: 1000 },
      { id: 'workersRequests', label: 'Workers requests', used: 5000, included: 10000 }
    ]
  };
  const capacity = ux.userCapacity(result, { workersRequests: 5000 }, 100);
  assert.deepEqual(capacity, {
    base: 50, extra: 0, total: 50, label: 'Workers requests', limit: 10000
  });
  const chosen = result.lines.find(line => line.label === capacity.label);
  assert.ok(pricing.planAllowanceIds.includes(chosen.id));
});

test('default scenario capacity uses Durable Objects requests instead of Workers AI', () => {
  const raw = JSON.parse(readFileSync(new URL('../scenario.json', import.meta.url), 'utf8'));
  const validated = scenario.validate(raw, catalog);
  assert.equal(validated.error, null);
  assert.equal(validated.dropped, 0);
  const current = validated.scenario;
  const params = Object.fromEntries(current.nodes.map(node => [node.id, node.p]));
  const model = engine.compute(current.nodes, current.edges, catalog.types, params, {}, {}, pricing.hoursPerMonth);
  const usage = engine.usage(current.nodes, model.res, params, pricing.hoursPerMonth);
  const result = pricing.monthlyCost('paid', Object.assign({}, usage, {
    rateMonthly: pricing.monthlyUsage(model.rate)
  }));
  const capacity = ux.userCapacity(result, usage, 100);
  assert.ok(capacity);
  assert.notEqual(capacity.label, 'Workers AI Neurons');
  assert.notEqual(capacity.base, 153);
  assert.deepEqual(capacity, {
    base: 10000, extra: 116144, total: 126144,
    label: 'Durable Objects requests', limit: 1000000
  });
});

test('verified node notes do not mark workload fields as verified', () => {
  const def = { verified: 'Verified prices and limits.' };
  assert.deepEqual(ux.fieldProvenance(def, 'price'), {
    kind: 'verified', label: 'Verified default · editable'
  });
  assert.deepEqual(ux.fieldProvenance(def, 'latency'), {
    kind: 'assumption', label: 'Editable assumption'
  });
  assert.equal(ux.fieldProvenance({}, 'price').kind, 'assumption');
});

test('keyboard connect targets exclude the source and use accessible names', () => {
  const nodes = [
    { id: 'a', type: 'traffic', alias: 'Front door' },
    { id: 'b', type: 'workers' },
    { id: 'c', type: 'traffic' }
  ];
  assert.deepEqual(ux.connectTargets(nodes, 'a'), [
    { id: 'b', label: 'Workers' },
    { id: 'c', label: 'Traffic' }
  ]);
  assert.deepEqual(ux.connectTargets([], 'a'), []);
});

test('sheet focus trap cycles the ordered set and redirects escaped focus', () => {
  const focusable = ['retry', 'close', 'costs', 'connect'];
  assert.equal(ux.trapFocus('retry', true, focusable), 'connect');
  assert.equal(ux.trapFocus('connect', false, focusable), 'retry');
  assert.equal(ux.trapFocus('close', true, focusable), 'retry');
  assert.equal(ux.trapFocus('close', false, focusable), 'costs');
  assert.equal(ux.trapFocus('zoom', false, focusable), 'retry');
  assert.equal(ux.trapFocus('zoom', true, focusable), 'connect');
  assert.equal(ux.trapFocus('close', false, []), null);
});

test('banner errors are scoped and channel failures take priority', () => {
  const save = { message: 'Save failed' };
  const copy = { message: 'Link too large' };
  const channel = { message: 'Disconnected' };
  const errors = { save, copy };
  assert.equal(ux.bannerError(errors), save);
  delete errors.copy;
  assert.equal(ux.bannerError(errors), save);
  errors.channel = channel;
  assert.equal(ux.bannerError(errors), channel);
  delete errors.channel;
  delete errors.save;
  assert.equal(ux.bannerError(errors), null);
});

test('sheet focusables respect tab order and include summaries even inside closed details', () => {
  const el = (tag, opts) => ({
    tagName: tag,
    tabIndex: opts.tabIndex ?? 0,
    disabled: !!opts.disabled,
    offsetParent: opts.offsetParent === false ? null : {},
    closest: () => opts.closedDetails ? {} : null
  });
  assert.equal(ux.sheetFocusable(el('SUMMARY', { closedDetails: true })), true);
  assert.equal(ux.sheetFocusable(el('A', { closedDetails: true })), false);
  assert.equal(ux.sheetFocusable(el('A', {})), true);
  assert.equal(ux.sheetFocusable(el('BUTTON', { disabled: true })), false);
  assert.equal(ux.sheetFocusable(el('BUTTON', { tabIndex: -1 })), false);
  assert.equal(ux.sheetFocusable(el('INPUT', { offsetParent: false })), false);
});

test('recovered bootstrap keeps pending or dirty local edits instead of applying stored data', () => {
  assert.equal(core.bootstrapAction(false, false, false), 'apply');
  assert.equal(core.bootstrapAction(true, false, false), 'identity');
  assert.equal(core.bootstrapAction(false, true, false), 'identity');
  assert.equal(core.bootstrapAction(false, false, true), 'identity');
  assert.equal(core.bootstrapAction(true, true, true), 'identity');
});

test('workspace keeps the legacy inspector and palette without course navigation', () => {
  const html = readFileSync(new URL('../src/index.html', import.meta.url), 'utf8');
  const app = readFileSync(new URL('../src/app.js', import.meta.url), 'utf8');
  const styles = readFileSync(new URL('../src/styles.css', import.meta.url), 'utf8');
  const build = readFileSync(new URL('../build.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(html, /PASO|PROBLEMA|CONVIENE SABER|QUÉ CAMBIÓ|APRENDERÁS|PROGRESO|EN ESTA SIMULACIÓN|nav-simulator|nav-lifecycle|nav-costs|global-search|help-popover|theme-toggle/);
  assert.match(html, /id="palette-list"/);
  assert.match(html, /id="search"[^>]*aria-label="Search components"/);
  assert.doesNotMatch(html, /lesson-|breadcrumb|lesson-subtitle/);
  assert.match(html, /aria-label="Costs and component inspector"/);
  assert.match(html, /id="tab-cost"[^>]*>Costs<\/button>/);
  assert.match(html, /id="tab-components"[^>]*>Inspector<\/button>/);
  assert.match(html, /class="locale-pill"[^>]*>ES<\/span>/);
  assert.match(html, /class="skip-link" href="#canvas-controls"/);
  assert.match(html, /id="header-tog-pal"[^>]*aria-controls="palette"[^>]*aria-expanded="true"/);
  assert.match(html, /id="header-tog-insp"[^>]*aria-controls="right-panel"[^>]*aria-expanded="true"/);
  const paletteToggle = html.match(/<button id="header-tog-pal"[\s\S]*?<\/button>/)[0];
  const inspectorToggle = html.match(/<button id="header-tog-insp"[\s\S]*?<\/button>/)[0];
  assert.match(paletteToggle, /<svg class="toggle-icon" viewBox="0 0 24 24"/);
  assert.match(inspectorToggle, /<svg class="toggle-icon" viewBox="0 0 24 24"/);
  assert.match(build, /panel-left-close/);
  assert.match(build, /panel-left-open/);
  assert.match(build, /panel-right-close/);
  assert.match(build, /panel-right-open/);
  assert.match(build, /'link'/);
  assert.match(build, /'file-json'/);
  assert.match(html, /<div class="stage-bar">\s*<div class="alerts"/);
  const header = html.match(/<header class="top">[\s\S]*?<\/header>/)[0];
  assert.match(header, /id="top-tog-pal"[\s\S]*?class="logo"/);
  assert.match(header, /id="top-tog-insp"[\s\S]*?id="save-indicator"[\s\S]*?class="locale-pill"[\s\S]*?id="copy-link"[\s\S]*?id="copy-json"/);
  assert.match(header, /id="copy-link"[^>]*aria-label="Copy link"[^>]*title="Copy link"/);
  assert.match(header, /id="copy-json"[^>]*aria-label="Copy JSON"[^>]*title="Copy JSON"/);
  assert.doesNotMatch(header, /share-full|share-short/);
  const simulator = html.match(/<section class="simulator-head"[\s\S]*?<\/section>/)[0];
  const controls = html.match(/<div class="canvas-controls"[\s\S]*?<\/div>/)[0];
  assert.doesNotMatch(header, /top-actions|reset-top|id="fit"/);
  assert.match(simulator, /id="simulator-title"/);
  assert.doesNotMatch(simulator, /copy-link|copy-json|breadcrumb|subtitle/);
  assert.match(controls, /id="canvas-controls" tabindex="-1"/);
  assert.match(controls, /id="start"[^>]*>Start simulation<\/button>/);
  assert.match(controls, /id="reset"/);
  assert.match(controls, /id="fit"/);
  assert.match(controls, /id="detail"/);
  assert.doesNotMatch(controls, /id="repeat"/);
  assert.match(controls, /id="tog-pal"[^>]*><svg class="toggle-icon"/);
  assert.match(controls, /id="tog-insp"[^>]*><svg class="toggle-icon"/);
  assert.match(app, /state\.running \? 'Pause simulation' : 'Start simulation'/);
  assert.match(app, /const GROUPS = window\.CATALOG\.groups/);
  assert.match(app, /class', 'edge-hit'/);
  assert.match(app, /class', 'edge-label-hit'/);
  assert.match(app, /const screenScale = 1 \/ Math\.max\(state\.zoom, 0\.01\)/);
  assert.match(app, /class="nlabel" x="34" y="62"/);
  assert.match(app, /class="nrole" x="70" y="76"/);
  assert.match(app, /fitText\(faceName, 7\)/);
  assert.match(app, /fitText\(badge\(n, r, true\), 4\)/);
  assert.match(app, /shareIcon\('link'\)/);
  assert.match(app, /shareIcon\('file-json'\)/);
  assert.match(app, /storefront[\s\S]*?Shop/);
  assert.match(app, /catalog\|sync[\s\S]*?Sync/);
  assert.doesNotMatch(app, /const compact = state\.zoom < 0\.65/);
  assert.match(app, /Math\.max\(0\.7/);
  assert.match(app, /Math\.max\(0\.35/);
  assert.match(app, /frame\(0\.7\)/);
  assert.match(app, /max-width: 900px/);
  assert.match(app, /class="node-focus-ring"/);
  assert.match(app, /function syncSvgFocus\(\)/);
  assert.match(app, /\$\('#tog-insp-label'\)/);
  assert.match(app, /paletteClosed \? 'panel-left-open' : 'panel-left-close'/);
  assert.match(app, /inspectorClosed \? 'panel-right-open' : 'panel-right-close'/);
  assert.match(app, /\$\('#top-tog-pal'\)\.addEventListener/);
  assert.match(app, /\$\('#top-tog-insp'\)\.addEventListener/);
  assert.match(app, /class="field-label"/);
  assert.match(app, /edge-share-hint/);
  assert.doesNotMatch(app, /\$\('#repeat'\)/);
  assert.doesNotMatch(app, /guideStep|guideFocus|guideBaseline|renderGuide|setGuideStep|phaseForType/);
  assert.doesNotMatch(styles, /data-theme="dark"|timeline-card|guide-card|learn-card|phase-focus/);
  assert.match(styles, /\.skip-link:focus\{transform:none/);
  assert.match(styles, /\.edge-hit\{[^}]*stroke-width:18[^}]*vector-effect:non-scaling-stroke/);
  assert.match(styles, /\.edge-hit:hover \+ \.edge/);
  assert.match(styles, /\.alerts\{position:static[^}]*z-index:6/);
  assert.match(styles, /\.toast\{[^}]*z-index:6/);
  assert.match(styles, /\.node-focus-ring\{[^}]*vector-effect:non-scaling-stroke/);
  assert.match(styles, /\.node(?::focus|\.focus) \.node-focus-ring\{stroke:var\(--green-ink\)/);
  assert.match(styles, /\.edge-label-hit\{[^}]*vector-effect:non-scaling-stroke/);
  assert.match(styles, /\.speeds input\{[^}]*min-height:32px/);
  assert.match(styles, /\.ghost\{[^}]*min-height:28px/);
  assert.match(styles, /\.canvas-pill\{[^}]*min-height:28px/);
  assert.match(styles, /\.canvas-pill\.primary\{[^}]*min-height:32px/);
  assert.match(styles, /\.tab\{[^}]*min-height:32px/);
  assert.match(styles, /\.field input,\.field select\{[^}]*min-height:32px/);
  assert.match(styles, /\.plan-in\{[^}]*min-height:28px/);
  assert.match(styles, /\.simulator-head\{padding:8px 24px\}/);
  assert.match(styles, /@media\(max-width:900px\)\{[^}]*\.metrics\{[^}]*repeat\(3/);
  assert.match(styles, /@media\(max-width:900px\)\{[\s\S]*?\.chaos\{[^}]*flex-wrap:wrap/);
  assert.match(styles, /\.save-indicator\[data-phase="saved"\]/);
  assert.match(styles, /\.share-button\{[^}]*width:28px[^}]*height:28px/);
  assert.match(styles, /\.tab\{[^}]*border-bottom:2px solid transparent[^}]*border-radius:0/);
  assert.match(styles, /\.tab\.on\{[^}]*border-bottom-color:var\(--green-ink\)[^}]*font-weight:600/);
  assert.doesNotMatch(styles, /\.tab\.on\{[^}]*box-shadow:(?!none)/);
  assert.doesNotMatch(styles, /lesson-|breadcrumb/);
  assert.match(styles, /\.sheet-head\{display:flex/);
  assert.match(styles, /\.header-toggle\.top-panel-toggle\{display:none\}/);
  assert.match(styles, /\.app:not\(\.mobile\)\.no-pal #top-tog-pal/);
  assert.match(styles, /\.app:not\(\.mobile\)\.no-insp #top-tog-insp/);
  assert.doesNotMatch(styles, /#header-tog-(?:pal|insp)\{position:fixed/);
  assert.doesNotMatch(styles, /\.header-toggle\[aria-expanded="(?:true|false)"\] \.toggle-icon\{transform:/);
  assert.match(styles, /--rust-ink:#8f3f20/);
  assert.match(styles, /--metric-label:#3f3a34/);
  assert.match(styles, /outline:2px solid var\(--green-ink\)/);
  assert.match(styles, /\.canvas-pill\.primary\{[^}]*3px 3px 0/);
  assert.match(styles, /\.panel-toggle\[aria-expanded="true"\] \.toggle-icon\{transform:rotate\(180deg\)/);
  assert.match(styles, /--bead-request:#b5522f/);
  assert.match(styles, /\.bead\{fill:var\(--bead-request\);stroke:var\(--bead-request-stroke\)/);
  assert.match(styles, /\.legend-dot\.request\{background:var\(--bead-request\)/);
  assert.match(styles, /\.legend-dot\.response\{background:var\(--bead-response\)/);
  assert.match(styles, /\.legend-dot\.risk\{background:var\(--bead-risk\)/);
  assert.match(styles, /\.nlabel\{font:800 13px/);
  assert.match(styles, /\.nrole\{font:400 11px/);
  assert.match(styles, /\.nbadge\{font:600 12px/);
  assert.match(styles, /\.nrate\{font:600 10px/);
});

test('overage stays visible in the metrics bar markup beside the Cloudflare total', () => {
  const html = readFileSync(new URL('../src/index.html', import.meta.url), 'utf8');
  const styles = readFileSync(new URL('../src/styles.css', import.meta.url), 'utf8');
  const metric = html.match(/<div class="metric"><span>Cloudflare<\/span>[\s\S]*?<\/div>/)[0];
  assert.match(metric, /id="m-cloudflare"/);
  assert.match(metric, /id="m-overage"[^>]*hidden/);
  assert.match(styles, /\.metric-overage\{/);
  assert.match(styles, /\.metric-overage\.over\{/);
});

test('bead palette keeps non-text contrast on paper and the canvas grid', () => {
  for (const color of ['b5522f', '6d2e16', '3f6f32', '294f22', '8f2f24']) {
    assert.ok(contrast(color, 'f4ebe0') >= 3, color + ' on paper');
    assert.ok(contrast(color, gridColor) >= 3, color + ' on grid');
  }
});

test('text and focus colors meet WCAG contrast on paper, sheet, card, and tinted metrics', () => {
  for (const background of ['f4ebe0', 'faf3e9', 'f8f0e6']) {
    assert.ok(contrast('8f3f20', background) >= 4.5, 'rust text on ' + background);
    assert.ok(contrast('426837', background) >= 3, 'focus ring on ' + background);
  }
  for (const background of ['cfe3b2', 'e7ddf5', 'fcdcbd']) {
    assert.ok(contrast('3f3a34', background) >= 4.5, 'metric label on ' + background);
  }
});

test('state core centralizes saving and persisted identity transitions', () => {
  const state = {
    scenarioRevision: null, scenarioHash: null, dirty: true, saving: false,
    saveError: { code: 'SAVE_FAILED', message: 'failed' }
  };
  core.setSaving(state, true);
  assert.equal(state.saving, true);
  assert.deepEqual(core.markSaved(state, { revision: '4', hash: 'hash-4' }), {
    revision: 4, hash: 'hash-4', etag: '"hash-4"'
  });
  assert.equal(state.scenarioRevision, 4);
  assert.equal(state.scenarioHash, 'hash-4');
  assert.equal(state.dirty, false);
  assert.equal(state.saveError, null);
  core.setSaving(state, false);
  assert.equal(state.saving, false);

  const rollback = Object.assign({}, state, { runId: 'run-7', saving: true });
  core.restoreIdentity(rollback, {
    scenarioRevision: null, scenarioHash: null, dirty: true,
    saveError: { code: 'SAVE_FAILED', message: 'failed' }
  });
  assert.equal(rollback.runId, 'run-7');
  assert.equal(rollback.saving, true);
  assert.equal(rollback.dirty, true);
  assert.equal(rollback.scenarioRevision, null);
});
