# Clover Vet — local graph updates

Run a fictional veterinary clinic in your browser. Watch each visit change an RDF graph, compare SQLite with IndexedDB and query the result with SPARQL. The app runs on a static site using Rete WebAssembly.

**[Open Clover Vet](clinic/index.html?months=2#home)** · [Play two months automatically](clinic/index.html?months=2&play=day#week) · [Try the fixed one-week benchmark](clinic/index.html)

<a href="clinic/index.html?months=2#week">
  <picture>
    <source media="(prefers-reduced-motion: reduce)" srcset="clinic/preview.png">
    <img src="clinic/preview.gif" width="960" height="432" style="max-width:100%;height:auto" alt="Open Clover Vet. Pepper moves from reception to vaccination and checkout as the graph highlights each change.">
  </picture>
</a>

## Follow a visit

1. Press **Step** on **Home**. The first update hands the clinic over to the day team. Compare the removed night shift with the new shift and watch the triple count change.
2. Choose **Inspector**, then **+ Day**. The clinic on the left records visits, treatments, calls and payments. On the right, **IT database** shows current facts. **Simulation** shows the events and people behind them. Select a node or a log entry to see its connections.
3. Open **History**. Set the end of the comparison to a booking change and the start to the preceding event. The old time disappears and a new one takes its place. **Inspect B** lets you query that point in time. **Return to live** restores your saved position.

## Inspect a lab sample or a medicine purchase

In **Ontology**, select **Lab samples** and follow the links to the patient, visit and collector. Open the related **SHACL** rules to see how the app checks sample identity and collection times. **Validate snapshot** checks the combined graph at the selected event.

After a few days, open **Files & queries**. Run **Lab sample timeline** to follow a barcode to its result. **Medicine purchases** shows delivery status, supplier and price. **Medicine lots used** connects a visit to the batch it used. Opening stock has no purchase order in this run.

## Compare storage and rebuilds

The original file stays unchanged. The [JavaScript client](javascript.md#persistent-browser-edits) stores local edits in SQLite WASM using the origin private file system, or in IndexedDB. Each store has its own progress. If SQLite cannot open, the app tries IndexedDB automatically. If the editing worker is blocked, IndexedDB can still save changes directly from the page. Your SQLite save stays separate.

Under **Benchmarks**, compare rebuilding after every event, at day-end or at week-end with keeping one file per week. Times reflect this device, browser and workload. Try a short run before rebuilding after every event for several months.

- **Snapshot** applies the additions and removals and verifies the new file. Use it for current values and joins across weeks.
- **Delta** keeps additions in the default graph and removals in `urn:clover:removed`. A [federated query](federation.md) over the base and delta does not subtract removed facts automatically.
- **Weekly files** group records by the week they first appeared. Paying an older invoice can update an earlier file. Download a complete set from one checkpoint and try **Query all weeks**.

## Scope and storage

Use HTTPS or localhost in a browser with Web Workers and Web Locks. The SPARQL endpoint serves the current tab. Local storage can be cleared, so export a snapshot to keep a copy. The records, clinical outcomes and costs are synthetic.

[Static app source and local setup](https://github.com/caviri/rete/tree/main/docs/clinic) · [SHACL validation](shacl.md) · [Apps and experiments](apps.md)
