# paper.json: one paper, ready to cut into units

Every route into the pipeline ends in this file: `from_arxiv.py` (arXiv HTML), `from_markdown.py` (Markdown, which you
can write yourself from a PDF), or your own converter. `prep.py` reads it and writes the units the extractor sees.

```json
{
  "id": "2401.01234",
  "title": "A Paper Title",
  "abstract": "We propose $f(x)$ ... as in [[cites:b12]].",
  "authors": [{"name": "Ada Lovelace", "inst": "Analytical Engines Ltd", "orcid": "0000-0002-1825-0097"}],
  "licence": "CC BY 4.0",
  "source": "arxiv-html",
  "ids": {"arxiv": "2401.01234", "doi": "10.48550/arXiv.2401.01234", "url": "https://arxiv.org/abs/2401.01234"},
  "year": 2024,
  "venue": "arXiv",
  "sections": [
    {"id": "S1", "number": "1", "title": "Introduction", "level": 1, "blocks": [{"p": "..."}]}
  ],
  "bib": [{"key": "b12", "label": "12", "text": "A. Author. Title. Venue, 2023.", "title": "Title", "year": "2023",
           "doi": "10.1000/xyz", "arxiv": "2301.00001", "url": null}]
}
```

| Field | Required | Notes |
|---|---|---|
| `id` | yes | `[A-Za-z0-9._-]+`; names the folder and the `paper:` ref |
| `title`, `abstract` | yes | abstract in the inline format below (may be empty) |
| `authors` | yes | in order; `inst` and `orcid` optional |
| `licence` | no | SPDX-like name as printed ("CC BY 4.0"); decides whether unit text goes into the RDF |
| `source` | no | `arxiv-html`, `markdown`, `pdf`, ... (recorded in the context and the RDF) |
| `ids` | no | `arxiv`, `doi` and `url` become `schema:sameAs` IRIs; other keys stay in paper.json |
| `year`, `venue` | no | metadata only |
| `sections` | yes | flat, in reading order |
| `bib` | yes | may be empty; every `[[cites:key]]` should have an entry |

## Sections

`{"id": "S3.1", "number": "3.1", "title": "Method", "level": 2, "blocks": [...]}`

- `level` 1 is a section, 2 a subsection, and so on. Subsections follow their section in the list (no nesting).
- `number` is the printed number ("3.1"), "" when unnumbered, a letter for appendices ("A", "B.2").
- `id` is unique in the paper; the converters use `S<number>` or `x<n>` for unnumbered ones.
- `prep.py` skips References, Bibliography, Appendix and everything after it, checklists, and lettered sections, and
  records acknowledgments, funding and ethics statements as skipped too.

## Blocks

Each block is an object with one key.

| Block | Shape | Becomes |
|---|---|---|
| paragraph | `{"p": "text"}` | one unit `S3.p2` |
| display equation | `{"eq": "E = mc^2", "n": "(3)"}` | numbered: unit `S3.E3`; unnumbered: glued to the paragraph before it |
| list | `{"list": ["first item", "second item"]}` | one unit `S3.L1` |
| table | `{"table": {"n": "2", "caption": "text", "rows": [["Method", "Acc"], ["Ours", "91.2"]]}}` | unit `T2`, rows joined with ` \| ` |
| figure | `{"fig": {"n": "3", "caption": "text"}}` | unit `F3` (the caption) |
| theorem-like | `{"thm": {"kind": "theorem", "label": "Theorem 1", "text": "statement"}}` | unit `S3.Th1`; kind `algorithm` gives `S3.Alg1` |

Theorem kinds: theorem, lemma, proposition, corollary, definition, assumption, remark, example, claim, conjecture,
algorithm.

## Inline text

Text fields (`p`, list items, captions, cells, `thm.text`, `abstract`) are plain strings with four conventions:

- math as LaTeX source: `$...$` inline, `$$...$$` for display math inside a theorem or a list item;
- a citation as `[[cites:<key>]]`, with `<key>` a `bib[].key`; several citations are several markers;
- a footnote inline as ` (footnote: ...)`;
- a link as `text <https://...>`.

No HTML, no Markdown emphasis needed (it is kept as is if present).
