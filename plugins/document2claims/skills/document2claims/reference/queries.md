# Questions over a claims graph

`to_rdf.py` writes N-Triples, so any SPARQL store reads it. These queries are tested on the example paper with
rete-cli 0.8.0. Prefixes used below:

```sparql
PREFIX pc:     <https://w3id.org/rete/claims/>
PREFIX r:      <https://w3id.org/rete/claims/rel/>
PREFIX rdf:    <http://www.w3.org/1999/02/22-rdf-syntax-ns#>
PREFIX skos:   <http://www.w3.org/2004/02/skos/core#>
PREFIX schema: <https://schema.org/>
PREFIX prov:   <http://www.w3.org/ns/prov#>
PREFIX cito:   <http://purl.org/spar/cito/>
```

A claim is stored twice: as a `pc:Claim` statement node (with its unit, modality, order and provenance), and, when its
modality is `fact`, as the plain triple `s r:<predicate> o`. Query the plain triples for facts; query `pc:Claim`
nodes when the modality or the source unit matters.

## The results table

```sparql
SELECT ?method ?dataset ?metric ?value ?unit WHERE {
  ?res pc:entityKind "Result" ; r:hasMethod ?m ; r:onDataset ?d ; r:byMetric ?k ; r:hasValue ?value .
  ?m skos:prefLabel ?method . ?d skos:prefLabel ?dataset . ?k skos:prefLabel ?metric .
  OPTIONAL { ?c a pc:Claim ; rdf:subject ?res ; rdf:predicate r:hasValue ; pc:unit ?unit }
} ORDER BY ?dataset ?metric ?method
```

## What the paper proposes, and what each thing is

```sparql
SELECT ?label ?kind WHERE {
  ?paper a schema:ScholarlyArticle ; r:proposes ?x .
  ?x skos:prefLabel ?label ; pc:entityKind ?kind .
}
```

## Entities by kind

```sparql
SELECT ?kind (COUNT(?e) AS ?n) WHERE { ?e a pc:LocalEntity ; pc:entityKind ?kind } GROUP BY ?kind ORDER BY DESC(?n)
```

## Hedged, negated and attributed claims, with the unit they come from

```sparql
SELECT ?unit ?modality ?subject ?predicate ?object WHERE {
  ?c a pc:Claim ; pc:modality ?modality ; rdf:subject ?s ; pc:predicateLabel ?predicate ; rdf:object ?o ;
     prov:wasDerivedFrom ?u .
  ?u pc:unitId ?unit .
  ?s skos:prefLabel ?subject .
  OPTIONAL { ?o skos:prefLabel ?ol }
  BIND(COALESCE(?ol, STR(?o)) AS ?object)
  FILTER(?modality != "fact")
}
```

## Cited works with their identifiers

```sparql
SELECT ?work ?id WHERE {
  ?paper cito:cites ?w . ?w schema:name ?work .
  OPTIONAL { ?w schema:sameAs ?id }
}
```

## Joining papers

Each paper's local entities live under its own IRI, so two papers never share an entity node. They meet through
`pc:sameAsName` (the community's name for a well-known thing, such as "MMLU") and through cited works'
`schema:sameAs` (arXiv and DOI IRIs). In a store that holds many papers:

```sparql
SELECT ?name (COUNT(DISTINCT ?paper) AS ?papers) WHERE {
  ?e pc:sameAsName ?name ; pc:inPaper ?paper .
} GROUP BY ?name ORDER BY DESC(?papers) LIMIT 50
```
