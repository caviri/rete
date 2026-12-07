// Starts the shell after the house is on screen: the log's event subscriptions, the dashboard (rail, panels, tabs), the
// status bar, the console and results, the logs tab, the graph tab (its code loads on first open), the commands and menus.
import { app } from './app.js';
import * as LOG from './logs.js';
import { initDashboard, onSide, onTab } from './dashboard.js';
import { initStatusbar } from './statusbar.js';
import { initConsole } from './console.js';
import { initTerminal } from './terminal.js';
import { initGraphTab } from './graph-tab.js';
import { initActions } from './actions.js';
import { initViewportUi } from './viewport-ui.js';
import { initValidate } from './validate.js';
import { initDisplayPanel } from './display-panel.js';
import { $, esc } from './shared.js';
import { renderExplorer } from './statevars-ui.js';
import { t } from './i18n.js';
import { initMaterialsBoot } from './materials-boot.js';

export function initShell() {
  LOG.subscribeApp();
  const shell = initDashboard();
  initStatusbar();
  initConsole();
  initTerminal();
  initMaterialsBoot();   // the Materials section loads when its panel opens (materials-boot.js)
  import('./fea-materials-tools.js').then(m => m.initFeaMaterialsBoot()).catch(e => console.warn('[building] the material analysis properties did not start', e));   // small: the inspector provider and two tools; fea-materials.js loads on first use
  import('./bridges-tools.js').then(m => m.initBridgesBoot()).catch(e => console.warn('[building] the thermal bridge tools did not start', e));   // small: the tools list_bridges, run_bridge, bridge_results; the analysis loads when one is called
  import('./signals-ui.js').then(m => m.bootSignals()).catch(e => console.warn('[building] the simulated signals did not start', e));   // defines app.signals; computes nothing until used (signals-ui.js)
  if (app.pendingResult) { const [r, o] = app.pendingResult; app.pendingResult = null; app.results.show(r, o); }
  // the log tab, its unread badge
  const lg = LOG.mountLogs($('tp-logs')); app.logsUi = lg;
  LOG.subscribe(() => { const n = LOG.unreadCount(); shell.setBadge('logs', n ? (n > 99 ? '99+' : String(n)) : null, !!n); });
  onTab('logs', () => { LOG.setVisible(true); lg.draw(); shell.setBadge('logs', null); });
  app.on('tab', e => { LOG.setVisible(!!e && e.tab === 'logs'); });
  LOG.setVisible(false);
  initGraphTab();
  initActions();
  initViewportUi();
  initDisplayPanel();
  initValidate();
  import('./yearview-ui.js').then(m => m.initYearview()).catch(e => console.error('[building] the year overview did not start', e));   // the year overview (yearview.js): its code is small until it opens
  // the thermal model loads when its panel opens
  onSide('thermal', () => {
    if (!app.svc) { $('thermSec').innerHTML = `<p class="note">${t('The thermal day needs the services layer, which is not loaded.')}</p>`; return; }
    if (!app.thermal) app.loadThermal().catch(e => console.error('[building] thermal failed to load', e));
  });
  // the analysis panes (README "Analysis panes"): each module is imported the first time its pane opens and fills its own body
  const analysisPane = (id, body, file, init) => onSide(id, () => {
    import(file).then(m => m[init](document.getElementById(body))).catch(e => { console.error('[building] ' + file + ' failed to load', e); const b = document.getElementById(body); if (b) b.innerHTML = `<p class="note">${t('This analysis could not be loaded: {why}', { why: esc(e.message || String(e)) })}</p>`; });
  });
  analysisPane('structure', 'feaSec', './structure-ui.js', 'openStructurePane');
  analysisPane('bridges', 'bridgeSec', './bridges-ui.js', 'openBridgesPane');
  analysisPane('wind', 'windSec', './wind-ui.js', 'openWindPane');
  analysisPane('equations', 'eqSec', './equations-ui.js', 'openEquationsPane');
  // the energy model loads when its tab opens (the tab is only there with the 2026-11-29 services file)
  onTab('energy', () => { if (!app.svc || !(app.systems && app.systems.energy)) { const p = $('tp-energy'); if (p && !p.firstChild) p.innerHTML = `<div class="empty" style="padding:var(--sp-4)">${t('The energy model needs the services layer with an energy section.')}</div>`; return; } if (!app.energy || app.energy.stub) app.loadEnergy().catch(e => console.error('[building] energy failed to load', e)); });
  // the states panel: the variables of the selection, or the overview
  const varBody = () => $('varBody');
  const showVars = () => { const b = varBody(); if (b) renderExplorer(b); };
  let vt = 0; const later = () => { if (shell.state().side !== 'states') return; clearTimeout(vt); vt = setTimeout(showVars, 200); };
  onSide('states', showVars); for (const ev of ['value', 'values', 'reset', 'scenario']) app.on(ev, later);
  // the link in the address bar
  app.on('ready', () => { if (location.hash.length > 1 && /v=1/.test(location.hash)) app.link.apply(location.hash); });
  window.addEventListener('hashchange', () => { if (/v=1/.test(location.hash) && app.ready) app.link.apply(location.hash); });
  return shell;
}
