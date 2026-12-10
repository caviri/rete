#!/usr/bin/env bash
# Builds docs/building/fea/analysis.rete, the tracked graph of the analysis panes, from its Turtle sources with the rete CLI in Docker (nothing is installed on the host):
# the vocabulary (analysis.ttl), the material property table (materials.ttl), the equations of the FEA (equations.ttl), of the page's older models (equations-page.ttl)
# and of the wind model (equations-wind.ttl),. shapes.ttl is NOT built in: its lists and property shapes are blank nodes, which the engine labels differently in every build, so the content hash would change each time; the page and the check pass it to Graph.shacl as text. A source that does not exist yet is skipped, so every owner can add its own.
#   bash docs/building/fea/build.sh
# The file has a title card, a type pyramid, a label index and a text index (the repo's convention for the FZK-Haus files). It is written under a temporary name and moved
# in place when the build succeeded. tests/gate/checks/check_building_fea_static.mjs fails when the triples of the tracked file differ from the triples the sources give;
# run this script again then. The CLI image is ghcr.io/caviri/rete-cli:${RETE_CLI_VERSION:-0.7.11}; the container is named ${FZK_NAME:-fzk-fea-s-build}, 2 GB of memory.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
IMAGE="ghcr.io/caviri/rete-cli:${RETE_CLI_VERSION:-0.7.11}"
SOURCES=(analysis.ttl materials.ttl equations.ttl equations-page.ttl equations-page-b.ttl equations-wind.ttl)
FILES=()
for f in "${SOURCES[@]}"; do
  if [ -f "$HERE/$f" ]; then FILES+=("$f"); fi
done
TMP=".analysis.tmp.rete"
CARD=".analysis.card.json"
trap 'rm -f "$HERE/$TMP" "$HERE/$CARD"' EXIT
cat > "$HERE/$CARD" <<'JSON'
{
  "title": "Analysis vocabulary, material table and equations of the FZK-Haus viewer",
  "description": "The terms of the finite element analyses of the FZK-Haus viewer (structural frames and plates, two-dimensional heat conduction, the wind analysis): models, runs, results, loads, assumptions, overrides, and their alignment to ifcOWL, BOT, QUDT, PROV-O, SOSA and OPM. The material property table (every value says whether it is from the data, a standard class, a typical value or an assumption), the equations the page computes with (LaTeX, content MathML, symbols with QUDT kind and unit, the function that implements each) and SHACL shapes. Labels and comments in English, Spanish and German. No measured data and no model results: those are made in the browser.",
  "license": "CC0-1.0",
  "source": "https://github.com/caviri/rete (docs/building/fea)",
  "created": "2026-12-07",
  "keywords": ["finite element", "FEA", "ifcOWL", "BOT", "QUDT", "PROV-O", "SOSA", "SHACL", "equations", "MathML", "heat conduction", "structural analysis", "FZK-Haus"],
  "example_queries": [
    "PREFIX an: <https://w3id.org/rete/cad/analysis#> PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#> SELECT ?eq ?label ?in WHERE { ?eq a an:Equation ; rdfs:label ?label ; an:implementedIn ?in FILTER(LANG(?label) = \"en\") } ORDER BY ?in ?eq",
    "PREFIX an: <https://w3id.org/rete/cad/analysis#> PREFIX qudt: <http://qudt.org/schema/qudt/> PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#> SELECT ?class ?property ?value ?unit ?origin WHERE { ?class an:hasPropertyValue ?v . ?v an:property ?property ; qudt:numericValue ?value ; qudt:unit ?unit ; an:origin ?origin } ORDER BY ?class ?property"
  ]
}
JSON
MSYS_NO_PATHCONV=1 docker run --rm --name "${FZK_NAME:-fzk-fea-s-build}" --memory 2g --user "$(id -u):$(id -g)" -v "$HERE:/in" -w /in "$IMAGE" \
  build "${FILES[@]}" -o "$TMP" --pyramid-algo types --label-index --text-index --card-file "$CARD" --no-card-costs > /dev/null
mv -f "$HERE/$TMP" "$HERE/analysis.rete"
echo "built analysis.rete ($(wc -c < "$HERE/analysis.rete") bytes) from ${FILES[*]}"
