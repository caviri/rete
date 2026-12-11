// The file's dataset card as a VoID description, so Comunica's own VoID
// estimators give its planner cardinalities without reading any data.
//
// The card carries `triple_count`, `predicates` [[iri, count]] and `classes`
// [[iri, instances]], each list cut at `top_n`. A list shorter than `top_n` is
// complete, and only a complete list is passed on: the estimator answers 0 for
// a predicate missing from the property partitions, and a 0 makes Comunica
// prune the source for that pattern.
//
// The estimators are not exported by their package; this imports them from
// its lib folder until they are (see docs/comunica.md).
import { estimatePatternCardinality } from '@comunica/actor-rdf-metadata-extract-void/lib/Estimators';
import type { IVoidDataset } from '@comunica/actor-rdf-metadata-extract-void/lib/Types';
import type { IDataset } from '@comunica/types';
import { Algebra, isKnownOperation } from '@comunica/utils-algebra';
import { estimateCardinality } from '@comunica/utils-query-operation';
import type * as RDF from '@rdfjs/types';

type Counts = [string, number][];

const unwrap = (iri: string): string => iri.replace(/^<|>$/gu, '');

/** A VoID description of the card, or undefined when the file has no usable card. */
export function cardToVoid(card: Record<string, unknown> | null, identifier: string): IVoidDataset | undefined {
  if (!card || typeof card.triple_count !== 'number') {
    return undefined;
  }
  const topN = typeof card.top_n === 'number' ? card.top_n : Number.POSITIVE_INFINITY;
  const complete = (list: unknown): list is Counts => Array.isArray(list) && list.length < topN;
  const predicates = card.predicates;
  const classes = card.classes;
  return {
    identifier,
    triples: card.triple_count,
    entities: undefined,
    classes: Array.isArray(classes) ? classes.length : undefined,
    classPartitions: complete(classes) ?
      Object.fromEntries(classes.map(([ iri, n ]) => [ unwrap(iri), { entities: n, propertyPartitions: undefined }])) :
      undefined,
    distinctSubjects: undefined,
    distinctObjects: undefined,
    propertyPartitions: complete(predicates) ?
      Object.fromEntries(predicates.map(([ iri, n ]) =>
        [ unwrap(iri), { triples: n, distinctSubjects: undefined, distinctObjects: undefined }])) :
      undefined,
    uriRegexPattern: undefined,
    vocabularies: undefined,
  };
}

/** A Comunica dataset over a VoID description: patterns only, as the VoID actor does. */
export function voidDataset(description: IVoidDataset, source: string): IDataset {
  return {
    uri: description.identifier,
    source,
    async getCardinality(operation: Algebra.Operation): Promise<RDF.QueryResultCardinality | undefined> {
      if (isKnownOperation(operation, Algebra.Types.PATTERN)) {
        return estimatePatternCardinality(description, operation);
      }
      return undefined;
    },
  };
}

/** An estimate for any operation built from patterns (joins, unions, slices…), or undefined. */
export async function estimate(
  operation: Algebra.Operation,
  dataset: IDataset,
): Promise<RDF.QueryResultCardinality | undefined> {
  try {
    const cardinality = await estimateCardinality(operation, dataset);
    return Number.isFinite(cardinality.value) ? { ...cardinality, type: 'estimate' } : undefined;
  } catch {
    return undefined;
  }
}
