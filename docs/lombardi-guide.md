# Redrawing Lombardi — network drawings as a live graph

**[▸ Open the drawings →](lombardi.html)** — Mark Lombardi hand-inked networks
of banks, shell companies, arms deals and political scandal as diagrams of
names joined by curved lines. This page reads 51 of those drawings live out of
one `lombardi.rete` file over HTTP range and redraws each one in the browser —
nothing pre-rendered, every line comes back out of the graph.

<figure class="fig-center">
  <img src="img/lombardi-guide.png" alt="The Redrawing Lombardi app showing the Astra - Bmarc - Unwin sheet: the pencil photograph of the drawing with each redrawn name lettered on top of the handwritten one, a slider between redrawn and photograph, zoom controls, a left sidebar listing 51 drawings, a notation legend, and a log of the SPARQL queries sent to the .rete file.">
  <figcaption>The Astra - Bmarc - Unwin sheet: every redrawn name sits on the name Lombardi wrote, with the photograph of the sheet behind it.</figcaption>
</figure>

## Finding a drawing

The page opens on a sheet of cards, one per drawing, each a thumbnail in the
proportions of its own sheet; **All drawings** brings it back. Search the sidebar's 51 titles (`Harken`, `BCCI`, `Nugan Hand`…), each listed
with its node, arc and year-span counts, and pick one to have it redraw on the
sheet. In Lombardi's hand the *line style itself is the meaning*, so the
notation legend beside the drawing is drawn straight from the ontology inside
the `.rete` and lists only the arc types actually present in that sheet:
`Association` as a bidirectional solid arc, `FinancialTransaction` as a
directed dashed arc, `InfluenceControl` as a directed solid arc, `SaleProperty`
as a finely dotted curl with no arrowhead, `YearArrow` as a solid arrow into a
small ringed year marker along the timeline at the foot of the sheet. Click any
name to pull its **index card** — who it reaches, who reaches it, and which
other sheets it appears on — the browser's equivalent of the 14,500 real cards
Lombardi kept before he drew a single line.

## Where he put each name

Tolksdorf digitized who-connects-to-whom, never coordinates. For 14 of the
drawings MoMA holds, the names were traced back onto the photograph of the
sheet, so each one sits where Lombardi wrote it and the photograph lies behind
the redrawing. A slider fades between the two: all the way to *photograph* and
only his own hand is left, with every name still clickable. The other 37 sheets
are arranged in his style, by rules measured on the 14 traced ones: every line
a gentle arc, uneven angles where lines meet, year markers on one dated row,
and about the same filled area whatever the number of names. This is not where
he put the names, so no photograph goes behind them.

On those sheets the arcs are his too: for each drawn line a curve was fitted to
the pencil in the photograph, a circular arc where he used the compass and a
Bézier where he did not, so the redrawing bends the way the drawing does. An
arc whose line could not be found keeps a plain rule (it turns about the middle
of the sheet). Institutions are circled and arrowheads are solid, as he inked
them, and the paper takes the colour of the sheet it stands for.

Each name is broken into lines where he broke it, read off the photograph
(970 of the 1,018 traced names; the rest are blank numbered circles). The
other sheets follow what those breaks show: a person's last name on a line of
its own (209 of 224 two-word names), a company a word to a line in its circle,
with a link word such as *of* kept on the line before.

Zoom with the wheel or a pinch, double-click, the `+` `−` `0` keys or the
buttons; drag to pan.

The positions were read off 2000 px photographs and are good to about 15 px. A
few nodes have no mark of their own on the paper (an unlabelled arrow tip) and
are set beside what they join, in italics. **Arrange** lets you drag any name
to correct it, or trace a sheet that has none; the positions download as JSON
in the format `scripts/lombardi_trace.py` reads, **Load** reopens a saved
trace, and **Reset** goes back to the traced positions.

In the graph each position is a GeoSPARQL feature: a `lo:Placement` joins an
actor to a sheet and carries a `POINT` in pixels of that sheet's photograph
(origin top-left, y downward), with `lo:x` and `lo:y` repeating it as integers.
Distances between placements of one sheet are pixel distances:

```sparql
PREFIX lo:   <https://w3id.org/rete/lombardi/>
PREFIX geo:  <http://www.opengis.net/ont/geosparql#>
PREFIX geof: <http://www.opengis.net/def/function/geosparql/>
PREFIX uom:  <http://www.opengis.net/def/uom/OGC/1.0/>
PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#>

# the names drawn closest to Bmarc on the Astra - Bmarc - Unwin sheet
SELECT ?name ?px WHERE {
  ?here lo:onSheet <http://lombardinetworks.net/network/1000/> ;
        lo:ofActor/rdfs:label "Bmarc" ; geo:hasGeometry/geo:asWKT ?w0 .
  ?p lo:onSheet <http://lombardinetworks.net/network/1000/> ;
     lo:ofActor/rdfs:label ?name ; geo:hasGeometry/geo:asWKT ?w .
  FILTER(?p != ?here)
  BIND(ROUND(geof:distance(?w0, ?w, uom:degree)) AS ?px)
} ORDER BY ?px LIMIT 8
```

`geof:sfWithin` against a `POLYGON` picks out a region of a sheet, and plain
comparisons on `lo:x` / `lo:y` answer "left of" and "above". The page carries
the tracing itself and reads the placements from the graph when the published
file has them.

## One graph, not 51

The 51 titles look like separate posters, but they aren't: Tolksdorf gave the
same actor the same node id wherever Lombardi drew it again, so hundreds of
people, banks and shells recur across sheets and the whole set joins into
**one** connected graph — following BCCI or a name like George H.W. Bush across
drawings is a graph walk, not a coincidence of spelling. Every panel on the
page is a live SPARQL query, and the "queries sent to the .rete" log makes the
cost of that visible: opening a drawing might read "640 KB read of 1.0 MB —
only what the queries touched," because a range read pulls only the bytes each
query needs, never the whole file.

## The same data, queryable

- [`lombardi`](playground.html#dataset=lombardi&load=lazy) — all 51 drawings as
  one graph, 70.4K triples: query who connects two scandals, which actors
  recur across sheets, or turn reasoning on to derive every typed arc.

Digitized node by node and arc by arc by **Robert Tolksdorf** (Freie
Universität Berlin) from Mark Lombardi's originals, published at
[lombardinetworks.net](https://lombardinetworks.net/) under
**CC BY-NC-SA 4.0** — this graph carries that licence and credit forward.
