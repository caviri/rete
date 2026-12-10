//! SPARQL 1.1 federated query (`SERVICE`) — the client seam and result parsing.
//!
//! The engine itself performs no I/O (the same rule as [`RangeReader`]): a
//! `SERVICE <endpoint> { … }` block is lowered to a plan node that, at
//! evaluation time, hands the serialized sub-query to a host-injected
//! [`ServiceClient`] and joins the returned solutions back into the pipeline.
//! The CLI backs the seam with an HTTP client, the wasm bindings with XHR; a
//! `Rete` with no client attached errors on (non-SILENT) `SERVICE`.
//!
//! Solutions cross the seam as [`Binding`]s of variable → **N-Triples term
//! token** (`<iri>`, `"lit"@lang`, `"lit"^^<dt>`, `_:b0`) — the same canonical
//! tokens the engine uses everywhere — so [`parse_sparql_json_results`] is the
//! one place the SPARQL protocol's JSON shape is understood.
//!
//! [`RangeReader`]: crate::reader::RangeReader

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use crate::bgp::Binding;
use crate::file::Rete;

/// Executes one SPARQL query against a remote endpoint (the SPARQL Protocol)
/// and returns its solutions. Implementations own transport, auth, and
/// timeouts; they typically `POST` the query with
/// `Accept: application/sparql-results+json` and feed the body through
/// [`parse_sparql_json_results`]. Errors are strings, surfaced verbatim as the
/// query error (or, under `SERVICE SILENT`, swallowed per the spec) — name the
/// endpoint in the message, the engine adds no prefix.
pub trait ServiceClient: Send + Sync {
    fn query(&self, endpoint: &str, query: &str) -> Result<Vec<Binding>, String>;

    /// Is `iri` a `.rete` file this client can open? `Ok(None)` means it is
    /// not one (or this client opens no files): the block goes to
    /// [`query`](Self::query) as a SPARQL endpoint, exactly as before. `Ok(Some)`
    /// is the open file, which the engine queries directly and joins on terms.
    /// `Err` is a failure to open (named by the message): an error for the
    /// query, or one empty solution under `SERVICE SILENT`.
    ///
    /// Called once per `SERVICE` block per evaluation; implementations should
    /// cache (see [`FileServices`]).
    fn open_rete(&self, iri: &str) -> Result<Option<Arc<Rete>>, String> {
        let _ = iri;
        Ok(None)
    }
}

/// Opens an IRI as a [`Rete`], for [`FileServices`]. The host supplies it: the
/// CLI backs it with the HTTP reader and local paths, a server with an
/// allow-list, tests with in-memory graphs. `Ok(None)` = "not a `.rete`" (the
/// caller then treats the IRI as a SPARQL endpoint); the decision is the
/// opener's, made from the file's magic number, not the name.
pub trait ReteOpener: Send + Sync {
    fn open(&self, iri: &str) -> Result<Option<Rete>, String>;
}

enum Verdict {
    File(Arc<Rete>),
    Endpoint,
}

/// A [`ServiceClient`] that can also answer `SERVICE <x>` with a `.rete`: a
/// registry of already-open graphs, an optional [`ReteOpener`] for the rest,
/// and an optional client for real SPARQL endpoints. Files opened (and the
/// "this is an endpoint" verdicts) are cached for the life of this object, so
/// a `SERVICE` evaluated many times opens its file once. Errors are not cached.
pub struct FileServices {
    endpoint: Option<Box<dyn ServiceClient>>,
    opener: Option<Box<dyn ReteOpener>>,
    registered: Mutex<HashMap<String, Arc<Rete>>>,
    verdicts: Mutex<HashMap<String, Verdict>>,
}

impl FileServices {
    /// `endpoint` serves every IRI that is not a file.
    pub fn new(endpoint: Option<Box<dyn ServiceClient>>) -> Self {
        FileServices {
            endpoint,
            opener: None,
            registered: Mutex::new(HashMap::new()),
            verdicts: Mutex::new(HashMap::new()),
        }
    }

    /// Open unregistered IRIs through `opener`.
    pub fn with_opener(mut self, opener: Box<dyn ReteOpener>) -> Self {
        self.opener = Some(opener);
        self
    }

    /// Answer `SERVICE <iri>` with `rete`. Replaces an earlier registration.
    pub fn register(&self, iri: &str, rete: Arc<Rete>) {
        self.registered
            .lock()
            .unwrap()
            .insert(iri.to_string(), rete);
    }
}

impl ServiceClient for FileServices {
    fn query(&self, endpoint: &str, query: &str) -> Result<Vec<Binding>, String> {
        match &self.endpoint {
            Some(c) => c.query(endpoint, query),
            None => Err(format!("{endpoint}: no SPARQL endpoint client attached")),
        }
    }

    fn open_rete(&self, iri: &str) -> Result<Option<Arc<Rete>>, String> {
        if let Some(r) = self.registered.lock().unwrap().get(iri) {
            return Ok(Some(r.clone()));
        }
        let Some(opener) = &self.opener else {
            return Ok(None);
        };
        // Held across the open: two threads asking for one IRI open it once.
        let mut verdicts = self.verdicts.lock().unwrap();
        match verdicts.get(iri) {
            Some(Verdict::File(r)) => return Ok(Some(r.clone())),
            Some(Verdict::Endpoint) => return Ok(None),
            None => {}
        }
        match opener.open(iri)? {
            Some(rete) => {
                let r = Arc::new(rete);
                verdicts.insert(iri.to_string(), Verdict::File(r.clone()));
                Ok(Some(r))
            }
            None => {
                verdicts.insert(iri.to_string(), Verdict::Endpoint);
                Ok(None)
            }
        }
    }
}

/// Rename the blank nodes of a block's solutions so they cannot equal a blank
/// node of the outer query (labels are file-local; two files' `_:b0` are two
/// nodes). `scope` names the source.
pub(crate) fn isolate_blank_nodes(bindings: &mut [Binding], scope: &str) {
    for b in bindings {
        for v in b.values_mut() {
            if let Some(label) = v.strip_prefix("_:") {
                *v = format!("_:svc{scope}.{label}");
            }
        }
    }
}

/// Parse a SPARQL 1.1 Query Results JSON document (`application/sparql-results+json`)
/// into bindings of variable → N-Triples term token. An ASK document (no
/// `results`) yields no bindings. Unknown per-binding fields are ignored;
/// `xsd:string` datatypes are dropped (a simple literal — matching how plain
/// literals are tokenized everywhere else in the engine).
pub fn parse_sparql_json_results(body: &str) -> Result<Vec<Binding>, String> {
    let doc: serde_json::Value =
        serde_json::from_str(body).map_err(|e| format!("results are not JSON: {e}"))?;
    let Some(results) = doc.get("results") else {
        return Ok(Vec::new()); // an ASK response — no solutions to join
    };
    let bindings = results
        .get("bindings")
        .and_then(|b| b.as_array())
        .ok_or("malformed results: no bindings array")?;
    let mut out = Vec::with_capacity(bindings.len());
    for sol in bindings {
        let obj = sol.as_object().ok_or("malformed solution")?;
        let mut b = Binding::new();
        for (var, term) in obj {
            if let Some(token) = json_term_token(term) {
                b.insert(var.clone(), token);
            }
        }
        out.push(b);
    }
    Ok(out)
}

/// One JSON result term → its N-Triples token, `None` for a shape this reader
/// doesn't recognize (the binding is then treated as unbound — never a panic).
fn json_term_token(term: &serde_json::Value) -> Option<String> {
    let ty = term.get("type")?.as_str()?;
    // SPARQL 1.2 results: a triple term is `{"type":"triple","value":{"subject":…,
    // "predicate":…,"object":…}}`, each part a term of its own; rete stores it
    // as the token `<<s p o>>`.
    if ty == "triple" {
        let v = term.get("value")?;
        let part = |k: &str| json_term_token(v.get(k)?);
        return Some(format!(
            "<<{} {} {}>>",
            part("subject")?,
            part("predicate")?,
            part("object")?
        ));
    }
    let value = term.get("value")?.as_str()?;
    match ty {
        "uri" => Some(format!("<{value}>")),
        "bnode" => Some(format!("_:{value}")),
        // Virtuoso emits the legacy "typed-literal"; treat it as "literal".
        "literal" | "typed-literal" => {
            let mut tok = String::with_capacity(value.len() + 8);
            tok.push('"');
            escape_literal_into(value, &mut tok);
            tok.push('"');
            if let Some(lang) = term.get("xml:lang").and_then(|l| l.as_str()) {
                tok.push('@');
                tok.push_str(lang);
                // SPARQL 1.2: the base direction is a member of its own
                // (`"its:dir"`); the stored token spells it `lang--dir`.
                if let Some(dir) = term.get("its:dir").and_then(|d| d.as_str()) {
                    if !lang.contains("--") {
                        tok.push_str("--");
                        tok.push_str(dir);
                    }
                }
            } else if let Some(dt) = term.get("datatype").and_then(|d| d.as_str()) {
                // xsd:string is the simple-literal datatype — keep the plain
                // token so it joins with locally-ingested plain literals.
                if dt != "http://www.w3.org/2001/XMLSchema#string" {
                    tok.push_str("^^<");
                    tok.push_str(dt);
                    tok.push('>');
                }
            }
            Some(tok)
        }
        _ => None,
    }
}

/// Escape a literal's lexical form for an N-Triples token (the JSON carries it
/// unescaped).
fn escape_literal_into(s: &str, out: &mut String) {
    for c in s.chars() {
        match c {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            other => out.push(other),
        }
    }
}

// --- the serializer (the inverse of the parser above) --------------------------
//
// `rete serve` speaks the SPARQL Protocol, so it must EMIT
// `application/sparql-results+json` too. Serializing here, next to the parser,
// keeps the whole JSON↔token mapping in one file (and round-trip-testable).

/// Serialize a SELECT result as a SPARQL 1.1 Query Results JSON document.
/// `vars` fixes the `head` order (pass the projection); solutions' bindings are
/// term tokens exactly as the engine returns them.
pub fn sparql_json_results(vars: &[String], solutions: &[Binding]) -> String {
    use serde_json::{json, Map, Value};
    let bindings: Vec<Value> = solutions
        .iter()
        .map(|sol| {
            let mut obj = Map::new();
            for (var, token) in sol {
                if let Some(term) = token_json_term(token) {
                    obj.insert(var.clone(), term);
                }
            }
            Value::Object(obj)
        })
        .collect();
    json!({
        "head": { "vars": vars },
        "results": { "bindings": bindings },
    })
    .to_string()
}

/// Serialize an ASK result as a SPARQL 1.1 Query Results JSON document.
pub fn sparql_json_ask(boolean: bool) -> String {
    serde_json::json!({ "head": {}, "boolean": boolean }).to_string()
}

/// One N-Triples term token → its JSON result term. `None` for a malformed
/// token (the binding is then omitted, never a panic).
pub fn token_json_term(token: &str) -> Option<serde_json::Value> {
    use crate::terms;
    use serde_json::json;
    if terms::is_quoted_triple(token) {
        let (s, p, o) = crate::ingest::quoted_triple_parts(token)?;
        return Some(json!({ "type": "triple", "value": {
            "subject": token_json_term(&s)?,
            "predicate": token_json_term(&p)?,
            "object": token_json_term(&o)?,
        }}));
    }
    if let Some(iri) = terms::iri_content(token) {
        return Some(json!({ "type": "uri", "value": iri }));
    }
    if terms::is_blank(token) {
        return Some(json!({ "type": "bnode", "value": token.strip_prefix("_:")? }));
    }
    if terms::is_literal(token) {
        let value = terms::literal_lexical(token)?;
        let lang = terms::lang_tag(token)?;
        if !lang.is_empty() {
            // SPARQL 1.2 results carry a base direction beside the tag:
            // `"xml:lang": "ar", "its:dir": "rtl"`.
            return Some(match terms::lang_dir(token) {
                Some(dir) => json!({
                    "type": "literal", "value": value, "xml:lang": lang, "its:dir": dir
                }),
                None => json!({ "type": "literal", "value": value, "xml:lang": lang }),
            });
        }
        let dt = terms::literal_datatype(token)?;
        if dt == "http://www.w3.org/2001/XMLSchema#string" {
            return Some(json!({ "type": "literal", "value": value }));
        }
        return Some(json!({ "type": "literal", "value": value, "datatype": dt }));
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_every_term_shape() {
        let body = r#"{
            "head": {"vars": ["s", "l", "n", "b", "u"]},
            "results": {"bindings": [
                {
                    "s": {"type": "uri", "value": "http://ex/a"},
                    "l": {"type": "literal", "value": "hi", "xml:lang": "en"},
                    "n": {"type": "literal", "value": "42",
                          "datatype": "http://www.w3.org/2001/XMLSchema#integer"},
                    "b": {"type": "bnode", "value": "b0"}
                },
                {
                    "s": {"type": "uri", "value": "http://ex/b"},
                    "l": {"type": "typed-literal", "value": "plain",
                          "datatype": "http://www.w3.org/2001/XMLSchema#string"}
                }
            ]}
        }"#;
        let sols = parse_sparql_json_results(body).unwrap();
        assert_eq!(sols.len(), 2);
        assert_eq!(sols[0]["s"], "<http://ex/a>");
        assert_eq!(sols[0]["l"], "\"hi\"@en");
        assert_eq!(
            sols[0]["n"],
            "\"42\"^^<http://www.w3.org/2001/XMLSchema#integer>"
        );
        assert_eq!(sols[0]["b"], "_:b0");
        // `u` is unbound in both rows; xsd:string normalizes to a plain literal.
        assert!(!sols[0].contains_key("u"));
        assert_eq!(sols[1]["l"], "\"plain\"");
    }

    #[test]
    fn escapes_literal_lexical_forms() {
        let body = r#"{"results": {"bindings": [
            {"l": {"type": "literal", "value": "a \"q\"\nb\\c"}}
        ]}}"#;
        let sols = parse_sparql_json_results(body).unwrap();
        assert_eq!(sols[0]["l"], "\"a \\\"q\\\"\\nb\\\\c\"");
    }

    #[test]
    fn ask_and_garbage_documents() {
        // An ASK response has no results member — zero solutions, not an error.
        assert!(parse_sparql_json_results(r#"{"boolean": true}"#)
            .unwrap()
            .is_empty());
        assert!(parse_sparql_json_results("not json").is_err());
        assert!(parse_sparql_json_results(r#"{"results": {}}"#).is_err());
    }

    /// The serializer is the parser's inverse: every term shape (IRI, plain /
    /// lang / typed / escaped literal, bnode, unbound) survives
    /// serialize→parse unchanged — the property `rete serve` relies on when a
    /// rete SERVICE client queries a rete endpoint.
    #[test]
    fn serialize_parse_round_trips_every_term_shape() {
        let vars: Vec<String> = ["s", "l", "n", "b", "e", "u"]
            .iter()
            .map(|v| v.to_string())
            .collect();
        let sols = vec![
            binding_of(&[
                ("s", "<http://ex/a>"),
                ("l", "\"hi\"@en"),
                ("n", "\"42\"^^<http://www.w3.org/2001/XMLSchema#integer>"),
                ("b", "_:b0"),
                ("e", "\"a \\\"q\\\"\\nb\\\\c\""),
                // `u` unbound
            ]),
            binding_of(&[("s", "<http://ex/b>"), ("l", "\"plain\"")]),
        ];
        let doc = sparql_json_results(&vars, &sols);
        let back = parse_sparql_json_results(&doc).unwrap();
        assert_eq!(back, sols, "serialize→parse must be the identity");
        // ASK round-trips to zero solutions (the parser's ASK contract).
        assert!(parse_sparql_json_results(&sparql_json_ask(true))
            .unwrap()
            .is_empty());
    }

    /// SPARQL 1.2 results: a base direction is `"its:dir"` beside `"xml:lang"`
    /// and a triple term is `{"type":"triple","value":{subject,predicate,object}}`;
    /// both read back to the tokens rete stores.
    #[test]
    fn sparql12_terms_serialize_as_the_12_json_and_read_back() {
        let dir = token_json_term("\"abc\"@ar--rtl").unwrap();
        assert_eq!(
            dir,
            serde_json::json!({"type":"literal","value":"abc","xml:lang":"ar","its:dir":"rtl"})
        );
        let triple = token_json_term(
            "<<<http://ex/a> <http://ex/b> <<<http://ex/c> <http://ex/d> \"x\"@en--ltr>>>>",
        )
        .unwrap();
        assert_eq!(triple["type"], "triple");
        assert_eq!(triple["value"]["subject"]["value"], "http://ex/a");
        assert_eq!(triple["value"]["object"]["type"], "triple");
        assert_eq!(
            triple["value"]["object"]["value"]["object"],
            serde_json::json!({"type":"literal","value":"x","xml:lang":"en","its:dir":"ltr"})
        );
        let vars = vec!["d".to_string(), "t".to_string()];
        let sols = vec![binding_of(&[
            ("d", "\"abc\"@ar--rtl"),
            (
                "t",
                "<<<http://ex/a> <http://ex/b> <<<http://ex/c> <http://ex/d> \"x\"@en--ltr>>>>",
            ),
        ])];
        let doc = sparql_json_results(&vars, &sols);
        assert!(!doc.contains("ar--rtl"), "{doc}");
        assert_eq!(parse_sparql_json_results(&doc).unwrap(), sols);
        // A reader also takes the older spelling, `"xml:lang": "ar--rtl"`.
        let old = r#"{"results":{"bindings":[{"d":{"type":"literal","value":"abc","xml:lang":"ar--rtl"}}]}}"#;
        assert_eq!(
            parse_sparql_json_results(old).unwrap(),
            vec![binding_of(&[("d", "\"abc\"@ar--rtl")])]
        );
    }

    fn binding_of(pairs: &[(&str, &str)]) -> Binding {
        pairs
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect()
    }
}
