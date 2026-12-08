// The citation of a value or an equation ("EN 1992-1-1, table 3.1, C25/30: fck", "EN ISO 6946: Rsi, heat flow upwards") is the data's own text and English. The
// words around the name of the standard go through t(); the standard's number, its class, the symbols and the titles of journals stay as they are.
import { t, lang } from './i18n.js';

const PARTS = [
  [/, table (?=\d)/, () => ', ' + t('table') + ' '],
  [/, class /, () => ', ' + t('class') + ' '],
  [/uncracked concrete/, () => t('uncracked concrete')],
  [/thickness up to (\d+) mm/, (m, n) => t('thickness up to {n} mm', { n })],
  [/horizontal heat flow/, () => t('horizontal heat flow')],
  [/heat flow upwards/, () => t('heat flow upwards')],
  [/heat flow downwards/, () => t('heat flow downwards')],
  [/for the assessment of surface humidity on opaque surfaces/, () => t('for the assessment of surface humidity on opaque surfaces')],
  [/\(as named in the comment of air\.js\)/, () => '(' + t('as named in the comment of air.js') + ')'],
];

export const sourceText = s => {
  if (lang === 'en' || typeof s !== 'string') return s;
  let out = s;
  for (const [re, f] of PARTS) out = out.replace(re, f);
  return out;
};
