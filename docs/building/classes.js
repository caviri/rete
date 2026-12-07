// IFC element class -> {flat colour for the "by class" mode, pretty name, on by default}.
// Ordered for the panel.
import { t, dl, lang } from './i18n.js';

export const CLASS_STYLE = {
  IfcWallStandardCase: { c: '#cbb89d', n: 'Walls', on: true },
  IfcSlab: { c: '#9aa0a6', n: 'Slabs / floors', on: true },
  IfcWindow: { c: '#7ec9ff', n: 'Windows', on: true },
  IfcDoor: { c: '#d98b5f', n: 'Doors', on: true },
  IfcStair: { c: '#b58cff', n: 'Stairs', on: true },
  IfcRailing: { c: '#ff9f43', n: 'Railings', on: true },
  IfcBeam: { c: '#c9a227', n: 'Beams', on: true },
  IfcMember: { c: '#8a9bb5', n: 'Members', on: true },
  IfcOpeningElement: { c: '#586074', n: 'Openings (voids)', on: false },
  IfcSpace: { c: '#4ade80', n: 'Rooms (spaces)', on: false },
};
export const CLASS_ORDER = Object.keys(CLASS_STYLE);
// the English name (logic, API, search); prettyEn is the same under another name for callers that must not change with the language
export const prettyEn = c => (CLASS_STYLE[c]?.n) || String(c).replace(/^Ifc/, '');
// the name shown on screen, in the current language
export const pretty = c => CLASS_STYLE[c] ? t(CLASS_STYLE[c].n) : dl('ifcClasses', c, prettyEn(c));
export const colOf = c => (CLASS_STYLE[c]?.c) || '#8895aa';

// Names that come from the data, in every language including English (the model's own names are German): the data's i18n tables give the name, and names.js
// translates what the tables lack; the model's name is only the last fallback (a house without the services data).
export const roomName = (guid, fallback) => dl('rooms', guid, fallback);
export const storeyName = (i, fallback) => dl('storeys', String(i), fallback);
export const elemName = n => (!n ? n : dl('houseElements', n.n, n.l));
// every spelling of a name, lower case, for the search box: the original and the translated one
export const nameForms = (n) => { const o = String(n.l).toLowerCase(); const x = (n.k === 'Space' ? roomName(n.n, n.l) : elemName(n)); return x && x !== n.l ? o + '\n' + String(x).toLowerCase() : o; };
