// Whether the results that the Wind and Structure vision modes paint exist yet. Tiny and free of imports of the solvers: vision-boot.js (loaded at start) uses it for the chips of
// the stand-in, vision-results.js for the modes themselves. A mode is available only while its result exists; the hint says what to run first.
import { app } from './app.js';
import { t } from './i18n.js';

export const windReady = () => { try { return !!(app.wind && app.wind.state && app.wind.state().available); } catch { return false; } };
export const structureRun = () => { try { const r = app.fea && app.fea.current ? app.fea.current() : null; return r && r.results && r.desc && !r.desc.slim ? r : null; } catch { return null; } };
export const structureReady = () => !!structureRun();
export const windWhy = () => t('run the wind simulation first (the Wind pane)');
export const structureWhy = () => t('run the structural analysis first (the Structure pane)');
// what the stand-in (before vision.js is loaded) says of these two modes
export const lateModes = () => [
  { id: 'wind', label: t('Wind'), ready: windReady, why: windWhy },
  { id: 'structure', label: t('Structure'), ready: structureReady, why: structureWhy },
];
