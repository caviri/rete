//! The CLI's [`ServiceClient`]: `SERVICE <endpoint> { … }` blocks are executed
//! over HTTP with the SPARQL Protocol (POST form, JSON results). rete-core owns
//! the parsing; this is only transport.

use std::collections::HashMap;
use std::sync::Arc;

use rete_core::{
    parse_sparql_json_results, Binding, FileServices, PrefixReader, RangeReader, Rete, ReteOpener,
    ServiceClient,
};

use super::range_source::{open_local_budget, open_reader_lazy, query_budget};
use crate::http::HttpRangeReader;

/// How `SERVICE <x>` may reach a `.rete` file: the flags of `sparql` and
/// `sparql-url`. http(s) files are always allowed (the query's author names the
/// URL, as with an endpoint); a local file is opened only when the user gave
/// it here, so a query cannot read arbitrary paths.
#[derive(clap::Args, Debug, Clone, Default)]
pub(crate) struct ServiceArgs {
    /// Answer `SERVICE <IRI>` with the local `.rete` at PATH (repeatable).
    /// The IRI is only a name: write it in the query as you give it here.
    #[arg(long = "service-file", value_name = "IRI=PATH")]
    service_file: Vec<String>,
    /// Let `SERVICE <file:///path/to.rete>` open any local `.rete` the query
    /// names (off by default: a query then cannot read local files).
    #[arg(long = "allow-local-service")]
    allow_local_service: bool,
}

impl ServiceArgs {
    /// The client for a query command: SPARQL endpoints over HTTP as always,
    /// and `.rete` files where the flags and the policy above allow.
    pub(crate) fn client(&self) -> anyhow::Result<Box<dyn ServiceClient>> {
        let mut mapped = HashMap::new();
        for spec in &self.service_file {
            let (iri, path) = spec
                .split_once('=')
                .filter(|(i, p)| !i.is_empty() && !p.is_empty())
                .ok_or_else(|| anyhow::anyhow!("--service-file wants IRI=PATH, got {spec:?}"))?;
            mapped.insert(iri.to_string(), path.to_string());
        }
        Ok(Box::new(
            FileServices::new(Some(Box::new(HttpServiceClient))).with_opener(Box::new(
                CliOpener {
                    mapped,
                    allow_local: self.allow_local_service,
                },
            )),
        ))
    }
}

/// Opens `SERVICE` IRIs as files: mapped names, `file:` IRIs (when allowed) and
/// http(s) URLs. The decision "file or endpoint" is the magic number, read
/// from the first bytes of the resource, which the open needs anyway.
struct CliOpener {
    mapped: HashMap<String, String>,
    allow_local: bool,
}

const MAGIC: &[u8; 4] = b"RETE";

impl ReteOpener for CliOpener {
    fn open(&self, iri: &str) -> Result<Option<Rete>, String> {
        if let Some(path) = self.mapped.get(iri) {
            return open_path(iri, path).map(Some);
        }
        if let Some(rest) = iri.strip_prefix("file://") {
            if !self.allow_local {
                return Err(format!(
                    "{iri}: local files are not opened by SERVICE unless given with                      --service-file IRI=PATH or allowed with --allow-local-service"
                ));
            }
            return open_path(iri, &file_iri_path(rest)).map(Some);
        }
        if iri.starts_with("http://") || iri.starts_with("https://") {
            return open_http(iri);
        }
        Ok(None)
    }
}

/// `file:///C:/x/y.rete` and `file:///x/y.rete` as paths.
fn file_iri_path(after_scheme: &str) -> String {
    let p = after_scheme.strip_prefix('/').unwrap_or(after_scheme);
    let bytes = p.as_bytes();
    if bytes.len() > 2 && bytes[1] == b':' {
        p.to_string() // a Windows drive path
    } else {
        format!("/{p}")
    }
}

fn open_path(iri: &str, path: &str) -> Result<Rete, String> {
    use std::io::Read;
    let mut head = [0u8; 4];
    std::fs::File::open(path)
        .and_then(|mut f| f.read_exact(&mut head))
        .map_err(|e| format!("{iri}: {path}: {e}"))?;
    if &head != MAGIC {
        return Err(format!("{iri}: {path} is not a .rete file"));
    }
    open_local_budget(path, query_budget(None)).map_err(|e| format!("{iri}: {e}"))
}

/// Probe an http(s) IRI. A `.rete` is opened lazily over ranges; anything else
/// is a SPARQL endpoint (`Ok(None)`). The probe is the open's own first read,
/// kept and replayed to the engine, so a file costs no request beyond its
/// normal open; an endpoint costs the reader's length probe (a HEAD and a GET, a few bytes
/// each), once per process: the verdict is cached.
/// An IRI that ends in `.rete` is never taken for an endpoint: failing to
/// read it says so instead.
fn open_http(iri: &str) -> Result<Option<Rete>, String> {
    let named_rete = iri.split(['?', '#']).next().unwrap_or(iri).ends_with(".rete");
    let not_a_file = |why: String| {
        if named_rete {
            Err(format!("{iri}: {why}"))
        } else {
            Ok(None)
        }
    };
    let reader = match HttpRangeReader::open(iri) {
        Ok(r) => r,
        Err(e) => return not_a_file(e.to_string()),
    };
    let len = reader.len();
    let first = rete_core::v06::FIRST_READ.min(len);
    let prefix = match reader.read_at(0, first) {
        Ok(p) => p,
        Err(e) => return not_a_file(e.to_string()),
    };
    if prefix.len() < 4 || &prefix[..4] != MAGIC {
        return not_a_file("not a .rete file (no RETE magic)".to_string());
    }
    let reader: Arc<dyn RangeReader + Send + Sync> =
        Arc::new(PrefixReader::new(reader, Arc::from(prefix)));
    open_reader_lazy(reader, len, query_budget(None))
        .map(Some)
        .map_err(|e| format!("{iri}: {e}"))
}

/// Cap on a SERVICE response body — a runaway endpoint must not exhaust RAM.
const MAX_RESPONSE: u64 = 256 * 1024 * 1024;

pub(crate) struct HttpServiceClient;

impl ServiceClient for HttpServiceClient {
    fn query(&self, endpoint: &str, query: &str) -> Result<Vec<Binding>, String> {
        let agent = ureq::builder()
            .timeout(std::time::Duration::from_secs(120))
            .build();
        let resp = agent
            .post(endpoint)
            .set("Accept", "application/sparql-results+json")
            // Public endpoints (Wikidata in particular) require an identifying
            // User-Agent and may throttle or reject the library default.
            .set("User-Agent", "rete-cli (SPARQL SERVICE federation)")
            .send_form(&[("query", query)])
            .map_err(|e| e.to_string())?;
        let mut body = String::new();
        use std::io::Read;
        resp.into_reader()
            .take(MAX_RESPONSE)
            .read_to_string(&mut body)
            .map_err(|e| format!("reading results: {e}"))?;
        parse_sparql_json_results(&body)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read as _, Write as _};
    use std::net::TcpListener;

    fn endpoint(status: &'static str, body: &'static str) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/sparql", listener.local_addr().unwrap());
        std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut request = [0u8; 8192];
            let _ = stream.read(&mut request);
            let response = format!(
                "HTTP/1.1 {status}\r\nContent-Type: application/sparql-results+json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            stream.write_all(response.as_bytes()).unwrap();
        });
        url
    }

    #[test]
    fn service_client_posts_and_parses_sparql_json() {
        let body = r#"{"head":{"vars":["x"]},"results":{"bindings":[{"x":{"type":"uri","value":"http://example.test/x"}}]}}"#;
        let rows = HttpServiceClient
            .query(&endpoint("200 OK", body), "SELECT ?x WHERE { ?x ?p ?o }")
            .unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["x"], "<http://example.test/x>");
    }

    #[test]
    fn service_client_surfaces_http_and_result_errors() {
        let http = HttpServiceClient
            .query(
                &endpoint("500 Internal Server Error", ""),
                "SELECT * WHERE { ?s ?p ?o }",
            )
            .unwrap_err();
        assert!(http.contains("500"));

        let parse = HttpServiceClient
            .query(
                &endpoint("200 OK", "not json"),
                "SELECT * WHERE { ?s ?p ?o }",
            )
            .unwrap_err();
        assert!(!parse.is_empty());
    }
}
