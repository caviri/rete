import type { ComunicaDataFactory } from '@comunica/types';
import type * as RDF from '@rdfjs/types';
import type { ReteTerm } from './rete';

/** Parses one N-Triples term token, as rete-graph's `Term.parse` does. */
export type ParseToken = (token: string) => ReteTerm;

/**
 * A rete-graph term as an RDF/JS term.
 *
 * Triple terms arrive as their N-Triples text, `<<( s p o )>>` (or the RDF-star
 * form `<< s p o >>`); they become RDF/JS quads, nested ones included.
 */
export function toRdfjsTerm(dataFactory: ComunicaDataFactory, term: ReteTerm, parse: ParseToken): RDF.Term {
  switch (term.kind) {
    case 'iri':
      return dataFactory.namedNode(term.value);
    case 'bnode':
      return dataFactory.blankNode(term.value.replace(/^_:/u, ''));
    case 'triple': {
      const [ subject, predicate, object ] = splitTripleTerm(term.value)
        .map(token => toRdfjsTerm(dataFactory, parse(token), parse));
      return dataFactory.quad(
        <RDF.Quad_Subject> subject,
        <RDF.Quad_Predicate> predicate,
        <RDF.Quad_Object> object,
      );
    }
    default: {
      if (term.lang) {
        const [ language, direction ] = term.lang.split('--');
        return direction ?
          dataFactory.literal(term.value, { language, direction: <'ltr' | 'rtl'> direction }) :
          dataFactory.literal(term.value, language);
      }
      return dataFactory.literal(term.value, term.datatype ? dataFactory.namedNode(term.datatype) : undefined);
    }
  }
}

/**
 * The three component tokens of a triple term's text, `<<( s p o )>>` or
 * `<< s p o >>`. Nested triple terms and quoted strings may contain spaces.
 */
export function splitTripleTerm(text: string): string[] {
  let inner = text.trim();
  inner = inner.startsWith('<<(') ? inner.slice(3, -3) : inner.slice(2, -2);
  inner = inner.trim();
  const parts: string[] = [];
  let depth = 0;
  let inString = false;
  let start = 0;
  for (let i = 0; i < inner.length; i++) {
    const char = inner[i];
    if (inString) {
      if (char === '\\') {
        i++;
      } else if (char === '"') {
        inString = false;
      }
      continue;
    }
    if (char === '"') {
      inString = true;
    } else if (inner.startsWith('<<', i)) {
      depth++;
      i++;
    } else if (inner.startsWith('>>', i)) {
      depth--;
      i++;
    } else if (char === ' ' && depth === 0) {
      if (i > start) {
        parts.push(inner.slice(start, i));
      }
      start = i + 1;
      if (parts.length === 2) {
        break;
      }
    }
  }
  parts.push(inner.slice(start));
  return parts.map(part => part.trim()).filter(Boolean);
}
