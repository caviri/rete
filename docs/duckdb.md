# DuckDB

The `rete` extension lets DuckDB run SQL over a `.rete` file, on disk or at an
`http(s)://` URL. A class in the graph shows up as a table and a predicate as a
column, so `GROUP BY` and joins work on RDF without a conversion step. Remote
files are read with the same range requests as every other [client](clients.md),
so a query fetches the parts of the file it needs. It is not a fast analytics
path: if your data already fits a table, Parquet is much quicker (see
[Numbers](#numbers)). Use the extension to look at a graph where it is, especially
a large one you have not downloaded.

To try the same tables and functions without installing anything, open the
[playground's SQL tab](playground-guide.md#sql). It reads the tables a query
names into DuckDB-Wasm in the page, up to a set number of rows per table.

## Install

There is no prebuilt binary yet. From the next rete release on, every
[GitHub release](https://github.com/caviri/rete/releases) will carry
`rete-duckdb-<version>-<platform>.zip` for `linux_amd64`, `linux_arm64`,
`osx_amd64`, `osx_arm64` and `windows_amd64`. Each zip holds one file,
`rete.duckdb_extension`. Keep that name: DuckDB derives the entry point from it.

The extension is unsigned, so DuckDB has to be told to accept it.

```sh
duckdb -unsigned
```

```sql
LOAD '/path/to/rete.duckdb_extension';
```

In Python:

```python
import duckdb
con = duckdb.connect(config={"allow_unsigned_extensions": "true"})
con.execute("LOAD '/path/to/rete.duckdb_extension'")
```

To build it from source:

```sh
git clone --recurse-submodules https://github.com/caviri/rete
cd rete/clients/duckdb
make configure && make release      # build/release/rete.duckdb_extension
make test_release                   # the SQL tests
```

One binary per platform loads in DuckDB 1.3.0 and later (tested on 1.3.2
through 2.0.1), because it uses DuckDB's stable C API. DuckDB's Python package
on Linux before 1.3 reports the platform `linux_amd64_gcc4` and refuses it.
There is no DuckDB-Wasm build. The extension is not in DuckDB's community
extensions registry yet.

## A quick tour

A local file, one class as a table:

```sql
SELECT * FROM rete_tables('tpch.rete');

SELECT l_returnflag, sum(l_quantity)
FROM rete_table('tpch.rete', 'lineitem')
GROUP BY 1;
```

The same on a remote file. Opening it costs one request; listing its tables
reads the file's schema section, not the graph:

```sql
SELECT table_name, row_count
FROM rete_tables('https://data.graphplaza.com/opencitations-meta/opencitations-meta.rete');
```

`rete_columns` lists the predicates of each class, with how often each occurs
and whether it repeats:

```sql
SELECT column_name, predicate, nullable, multi_valued
FROM rete_columns('tpch.rete')
WHERE table_name = 'lineitem';
```

A SPARQL query comes back as a table, one column per variable:

```sql
SELECT * FROM rete_sparql('tpch.rete',
  'SELECT ?p ?o WHERE { ?s ?p ?o } LIMIT 5');
```

Triples, optionally narrowed to one predicate. A `.rete` path in `FROM` is the
same as `rete_triples` with no filter:

```sql
SELECT s, o FROM rete_triples('g.rete', p := 'http://xmlns.com/foaf/0.1/name');
SELECT * FROM 'g.rete' LIMIT 5;
```

The card and the traffic so far:

```sql
SELECT card FROM rete_card('g.rete');          -- the Dataset Card, as JSON text
SELECT * FROM rete_stats('g.rete');            -- bytes_read, requests, ...
```

## How a graph becomes tables

Nothing is declared per dataset. The catalog is read from the file.

A class is a table, a predicate is a column, and the subject is the `_id`
column. Names are the last segment of the IRI, lowercased, with anything that is
not a letter, digit or underscore turned into `_`. A clash gets a trailing `_`.

The catalog comes from the Dataset Card, which is free because it travels with
the header. If the card was cut at its `top_n` limit, it comes from the file's
SCHEMA section, one range read at any graph size. Failing both, a local file is
walked; a remote file is never walked and the call fails with an error that
suggests `rete_sparql`. `catalog_source` in `rete_tables` says which one was used
(`card`, `schema` or `graph`).

A table has one row per subject. A predicate that some subject repeats becomes a
`LIST` column. That is decided from the planner statistics in the file
(`max_objects_per_subject`) when it has them, and from the counts otherwise.
The statistics are per predicate across the whole graph, so one repeated
`dcterms:title` anywhere makes `title` a list in every table that has it.

A column that every instance has is matched as a plain pattern; the others are
`OPTIONAL`. DuckDB tells the extension which columns a statement reads, and only
those go into the SPARQL it runs.

Types are guessed from the first 64 values of each predicate. XSD integer types
become `BIGINT`, `xsd:decimal`, `double` and `float` become `DOUBLE`,
`xsd:boolean` becomes `BOOLEAN`, `xsd:date` becomes `DATE` and `xsd:dateTime`
becomes `TIMESTAMP` (UTC). Everything else is `VARCHAR`: an IRI without its
brackets, or a literal's lexical form. A later value that does not fit stops the
query and says to pass `types := 'varchar'`, much as DuckDB's CSV sniffer does.
A real case: a `datePublished` that is `xsd:date` in the first 64 values and
`xsd:gYear` further on.

## Functions

`src` is a file path or an `http(s)://` URL. A file opened by one query stays open
for the rest of the process, with its caches.

| Function | Named parameters | Columns |
|---|---|---|
| `rete_tables(src)` | | `table_name`, `class`, `row_count`, `column_count`, `catalog_source` |
| `rete_columns(src)` | | `table_name`, `column_name`, `predicate`, `value_count`, `nullable`, `multi_valued`, `links_to` |
| `rete_table(src, table)` | `types`, `max_rows` | `_id`, then one column per predicate |
| `rete_sparql(src, query)` | `types` | one per variable; ASK gives `ask`, CONSTRUCT gives `s`, `p`, `o` |
| `rete_triples(src)` | `s`, `p`, `o`, `graph` | `s`, `p`, `o`, `o_datatype`, `o_lang` |
| `FROM 'x.rete'` | | the same as `rete_triples('x.rete')`, also for URLs |
| `rete_card(src)` | | `card` |
| `rete_stats(src)` | | `file_length`, `bytes_read`, `requests`, `quads`, `terms` |

Counts are `BIGINT` (`row_count`, `column_count`, `value_count` and every
column of `rete_stats`), `nullable` and `multi_valued` are `BOOLEAN`, and the
other columns of `rete_tables`, `rete_columns` and `rete_card` are `VARCHAR`.
`table` in `rete_table` is a table name from `rete_tables` or the class IRI. The `_id` row of `rete_columns` has no
predicate. The filters of `rete_triples` are IRIs, or N-Triples tokens when they
start with `<`, `"` or `_:`; they go to the engine as a triple pattern.

`types` is `'auto'` (the default: typed columns as above), `'varchar'` (lexical
forms as text) or `'tokens'` (N-Triples tokens as text). `max_rows` limits a
`rete_table` scan inside the engine. It exists because DuckDB does not push a
`LIMIT` into a table function, so `LIMIT 5` alone still reads a batch of
thousands of rows first, which matters on a large remote file.

In `rete_sparql`, `types := 'auto'` picks each column's type from the first 10,240
rows.

## Environment variables

| Variable | Effect |
|---|---|
| `RETE_MAX_REMOTE_MB` | Caps the bytes read from one remote file; a query that would go past it stops with an error naming the budget. Unset means no cap. |
| `RETE_DUCKDB_TRACE` | Any value: one stderr line per scan with the SPARQL it ran and the time spent in the engine, decoding and writing. |
| `RETE_HTTP_CONCURRENCY`, `RETE_HTTP_COALESCE_KB`, `RETE_HTTP_SPARSE_GAP_KB`, `RETE_HTTP_RETRIES`, `RETE_HTTP_WHOLE_MB`, `RETE_HTTP_TRACE` | The HTTP reader's settings, as for the other clients ([CLI: Over HTTP](cli.md#over-http)). |

## Limits

DuckDB's stable C API gives a table function the columns a statement reads, but
not its filters or its `LIMIT`. A `WHERE` therefore runs in DuckDB, after the rows
are decoded, and a selective lookup reads the whole table. Use `max_rows`, or
`rete_sparql` with the filter written in SPARQL, or the `s`, `p`, `o` filters of
`rete_triples`, when that matters.

Scans are single-threaded. Types are a guess from a sample, as above. A multi-valued
predicate is a `LIST`. `xsd:decimal` comes back as `DOUBLE`, not `DECIMAL`.
Remote files are never walked: without a usable card or SCHEMA section,
`rete_tables`, `rete_columns` and `rete_table` fail, and `rete_sparql` still works.
There is no `ATTACH` for a `.rete` file; that needs DuckDB's C++ extension API.

Decoding is where the time goes. The engine is about 15% of a large scan, and
about two thirds is turning term ids into strings. Filter pushdown and a
columnar result from the engine are the changes that would help.

## Numbers

Measured with the extension on DuckDB 2.0.1 and rete 0.7.10, in a container capped
at 4 GB.

| | TPC-H SF 0.01 (1.26 M triples) | TPC-H SF 0.1 (12.5 M triples) |
|---|---:|---:|
| queries answered correctly | 26 of 26 | 26 of 26 |
| all 26, extension | 5.5 s | 36.7 s |
| all 26, DuckDB on Parquet | 0.9 s | 1.3 s |
| peak memory, extension | 98 to 189 MB | 163 to 423 MB |

Parquet is 4 to 69 times faster per query at SF 0.1. On the remote OpenCitations
Meta file (62 GB, 5.7 billion triples), opening took 1 request and 0.13 MB;
listing its 32 tables from the SCHEMA section took 6 requests and 0.06 MB; and
`rete_table('roleintime', max_rows := 5)` on a 541-million-row table read 4.2 MB.

The extension source is in [`clients/duckdb`](https://github.com/caviri/rete/tree/main/clients/duckdb).
