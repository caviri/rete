//! Targeted edge-case, error-branch, and multimodal 0.9 architecture integration
//! coverage tests for `rete-core`.

use std::collections::BTreeSet;
use std::io::Cursor;
use std::sync::Arc;

use rete_core::age::{self, AgeError, AgeReader, Identities, Recipients};
use rete_core::blob::{
    b64_encoded_len, canonicalize_blobs_dir, file_lexical, resolve_blob_file, sniff, BlobBuf,
    BlobSpill,
};
use rete_core::build_record::finish_in_ram_with;
use rete_core::build_trace::{self, Collector, Phase};
use rete_core::columnar::{
    infer_predicate_type, query_triples_projected, scan_class_columns, ColData, ColFilter,
    ColFilterOp, ColType, ColumnCursor, ProjectedCol, TextMode,
};
use rete_core::csr_section::CsrBuildOpts;
use rete_core::edges::{self, CsrOpts, Direction, EdgeSpec, GraphScope, IdSpace};
use rete_core::extbuild::{build_external, ExtBuildError, ExternalBuildOptions};
use rete_core::fsst::{self, SymbolTable};
use rete_core::id64::{build_hybrid_v06, SparseChunkSpec, TripleBlock64, TripleBlock64Builder};
use rete_core::index::PermSet;
use rete_core::ingest::{
    assemble_dataset_checked, assemble_dataset_opts, parse_statements, parse_trig, AssembleOptions,
    GraphLayout, RawQuad,
};
use rete_core::overlay::Delta;
use rete_core::query::{set_query_threads, QueryLimits, QueryOpts, QueryOutput};
use rete_core::reader::{BytesReader, RangeReader, SliceReader};
use rete_core::seal::{SealKey, SealPlan, SealedRef};
use rete_core::sparql::{eval_query, eval_query_reasoned, eval_query_with};
use rete_core::text_index::TextIndexScope;
use rete_core::v06::write::WriteOpts;
use rete_core::vector_index::{
    parse_json_vector, parse_query_vector, VectorIndexOptions, VectorMetric, VectorQuant,
};
use rete_core::write_opts::{
    set_shapes, set_write_options, shapes, test_overrides, write_options, ClusterOpts, DictCodec,
    ShapeOpts, WriteOptions,
};
use rete_core::{verify, verify_ranged, Rete};

fn b64_encode(bytes: &[u8]) -> String {
    const LUT: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for c in bytes.chunks(3) {
        let b0 = c[0] as u32;
        let b1 = c.get(1).copied().unwrap_or(0) as u32;
        let b2 = c.get(2).copied().unwrap_or(0) as u32;
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(LUT[((n >> 18) & 63) as usize] as char);
        out.push(LUT[((n >> 12) & 63) as usize] as char);
        out.push(if c.len() > 1 {
            LUT[((n >> 6) & 63) as usize] as char
        } else {
            '='
        });
        out.push(if c.len() > 2 {
            LUT[(n & 63) as usize] as char
        } else {
            '='
        });
    }
    out
}

fn select_count(rete: &Rete, q: &str) -> usize {
    match eval_query(rete, q).expect("SPARQL query should succeed") {
        QueryOutput::Select(_, rows) => rows.len(),
        other => panic!("expected Select, got {other:?}"),
    }
}

#[test]
fn columnar_types_filters_lists_and_projected_triples() {
    let mut png = vec![0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];
    png.extend((0..200u8).cycle().take(240));
    let png_b64 = b64_encode(&png);

    let trig = format!(
        r#"
        @prefix : <http://ex/> .
        @prefix xsd: <http://www.w3.org/2001/XMLSchema#> .

        :e1 a :Record ;
            :p_i64 "-42"^^xsd:integer ;
            :p_i128 "99999999999999999999"^^xsd:integer ;
            :p_dec "12.5"^^xsd:decimal ;
            :p_dec_opaque "1.1234567890123456789012345678901234567890"^^xsd:decimal ;
            :p_dec_scale39 "100000000000000000000000.5"^^xsd:decimal ;
            :p_mix_num "10"^^xsd:integer ;
            :p_f64 "3.5"^^xsd:double ;
            :p_date "2024-05-01"^^xsd:date ;
            :p_ts "2024-05-01T12:00:00Z"^^xsd:dateTime ;
            :p_mix_time "2024-05-01"^^xsd:date ;
            :p_bool "true"^^xsd:boolean ;
            :p_utf8 "hello"@en ;
            :p_blob "{png_b64}"^^xsd:base64Binary ;
            :p_tags "10"^^xsd:integer , "20"^^xsd:integer ;
            :p_opt "present" .

        :e2 a :Record ;
            :p_i64 "100"^^xsd:integer ;
            :p_i128 "-88888888888888888888"^^xsd:integer ;
            :p_dec "7.25"^^xsd:decimal ;
            :p_dec_opaque "2.5"^^xsd:decimal ;
            :p_dec_scale39 "0.00000000000000000001"^^xsd:decimal ;
            :p_mix_num "4.75"^^xsd:decimal ;
            :p_f64 "NaN"^^xsd:double ;
            :p_date "2024-05-03+02:00"^^xsd:date ;
            :p_ts "2024-05-02T08:30:00"^^xsd:dateTime ;
            :p_mix_time "2024-05-02T08:30:00Z"^^xsd:dateTime ;
            :p_bool "false"^^xsd:boolean ;
            :p_utf8 :other_iri ;
            :p_tags "30"^^xsd:integer .

        :e3 a :Record ;
            :p_i64 "0"^^xsd:integer ;
            :p_i128 "123"^^xsd:integer ;
            :p_dec "0.125"^^xsd:decimal ;
            :p_f64 "-1.25"^^xsd:double ;
            :p_date "1970-01-01"^^xsd:date ;
            :p_ts "1970-01-01T00:00:00Z"^^xsd:dateTime ;
            :p_bool "true"^^xsd:boolean ;
            :p_utf8 _:b_anon .

        :g1 {{
            :ng_s :ng_p "named"@fr .
        }}
        "#
    );
    let quads = parse_trig(&trig).unwrap();

    for (with_typed, perms) in [
        (true, PermSet::ALL),
        (false, PermSet::ALL),
        (true, PermSet::CORE),
        (false, PermSet::CORE),
    ] {
        let mut ao = AssembleOptions::bindings();
        ao.with_pyramid = false;
        ao.perms = perms;
        ao.blobs = Some(64);
        let (v5, _) = assemble_dataset_opts(quads.clone(), &ao, |_, _| Vec::new());
        let bytes =
            finish_in_ram_with(v5, None, WriteOpts::default().with_typed_values(with_typed))
                .unwrap();
        let rete = Rete::open(&bytes).unwrap();
        let dict = rete.dictionary();

        assert_eq!(infer_predicate_type(&rete, 0), ColType::Utf8);
        let pid = |local: &str| dict.predicate_id(&format!("<http://ex/{local}>")).unwrap();

        assert_eq!(infer_predicate_type(&rete, pid("p_i64")), ColType::Int64);
        assert_eq!(infer_predicate_type(&rete, pid("p_i128")), ColType::Int128);
        assert_eq!(
            infer_predicate_type(&rete, pid("p_dec")),
            ColType::Decimal { scale: 3 }
        );
        assert_eq!(
            infer_predicate_type(&rete, pid("p_dec_scale39")),
            ColType::Float64
        );
        if with_typed {
            assert_eq!(
                infer_predicate_type(&rete, pid("p_dec_opaque")),
                ColType::Utf8
            );
        }
        assert_eq!(
            infer_predicate_type(&rete, pid("p_mix_num")),
            ColType::Float64
        );
        assert_eq!(infer_predicate_type(&rete, pid("p_f64")), ColType::Float64);
        assert_eq!(
            infer_predicate_type(&rete, pid("p_date")),
            ColType::DateDays
        );
        assert_eq!(
            infer_predicate_type(&rete, pid("p_ts")),
            ColType::TimestampMicros
        );
        assert_eq!(
            infer_predicate_type(&rete, pid("p_mix_time")),
            ColType::Utf8
        );
        assert_eq!(infer_predicate_type(&rete, pid("p_bool")), ColType::Bool);
        assert_eq!(infer_predicate_type(&rete, pid("p_utf8")), ColType::Utf8);
        assert_eq!(infer_predicate_type(&rete, pid("p_blob")), ColType::Utf8);

        let record_cid = dict.object_id("<http://ex/Record>");
        let projected = vec![
            ProjectedCol::Subject,
            ProjectedCol::Predicate {
                pred_id: pid("p_i64"),
                col_type: ColType::Int64,
                required: true,
            },
            ProjectedCol::Predicate {
                pred_id: pid("p_i128"),
                col_type: ColType::Int128,
                required: false,
            },
            ProjectedCol::Predicate {
                pred_id: pid("p_dec"),
                col_type: ColType::Decimal { scale: 3 },
                required: false,
            },
            ProjectedCol::Predicate {
                pred_id: pid("p_f64"),
                col_type: ColType::Float64,
                required: false,
            },
            ProjectedCol::Predicate {
                pred_id: pid("p_date"),
                col_type: ColType::DateDays,
                required: false,
            },
            ProjectedCol::Predicate {
                pred_id: pid("p_ts"),
                col_type: ColType::TimestampMicros,
                required: false,
            },
            ProjectedCol::Predicate {
                pred_id: pid("p_bool"),
                col_type: ColType::Bool,
                required: false,
            },
            ProjectedCol::Predicate {
                pred_id: pid("p_utf8"),
                col_type: ColType::Utf8,
                required: false,
            },
            ProjectedCol::Predicate {
                pred_id: pid("p_blob"),
                col_type: ColType::Utf8,
                required: false,
            },
            ProjectedCol::Predicate {
                pred_id: pid("p_tags"),
                col_type: ColType::List(Box::new(ColType::Int64)),
                required: false,
            },
            ProjectedCol::Predicate {
                pred_id: pid("p_opt"),
                col_type: ColType::List(Box::new(ColType::Utf8)),
                required: false,
            },
        ];

        for mode in [TextMode::Lexical, TextMode::Token] {
            let batches: Vec<_> =
                scan_class_columns(&rete, record_cid, &projected, &[], None, mode).collect();
            assert_eq!(batches.len(), 1);
            assert_eq!(batches[0].num_rows, 3);
            assert_eq!(batches[0].columns[0].len(), 3);
            assert!(!batches[0].columns[0].is_empty());
            if let ColData::List { offsets, child } = &batches[0].columns[10].data {
                assert_eq!(offsets.len(), 4);
                assert_eq!(child.len(), 3);
            } else {
                panic!("expected ColData::List");
            }
        }

        // Zero limit and explicit small limit + class_id = None scans
        let mut zero_cur = ColumnCursor::new(
            &rete,
            record_cid,
            &projected,
            &[],
            Some(0),
            TextMode::Lexical,
        );
        assert!(zero_cur.next_batch(&rete).is_none());

        let lim_batches: Vec<_> =
            scan_class_columns(&rete, None, &projected, &[], Some(2), TextMode::Lexical).collect();
        let lim_rows: usize = lim_batches.iter().map(|b| b.num_rows).sum();
        assert_eq!(lim_rows, 2);

        // Unconstrained subject scan (class_id = None, no required predicate)
        let optional_only = vec![
            ProjectedCol::Subject,
            ProjectedCol::Predicate {
                pred_id: pid("p_opt"),
                col_type: ColType::Utf8,
                required: false,
            },
        ];
        let all_subjs: usize =
            scan_class_columns(&rete, None, &optional_only, &[], None, TextMode::Token)
                .map(|b| b.num_rows)
                .sum();
        assert_eq!(all_subjs, 3);

        // Exercise all ColFilter constructors & operators
        let filter_cases = [
            (
                vec![ColFilter::int(pid("p_i64"), ColFilterOp::Ge, 0)],
                2usize,
            ),
            (
                vec![ColFilter::int(pid("p_i64"), ColFilterOp::Lt, 0)],
                1usize,
            ),
            (
                vec![ColFilter::int(pid("p_i64"), ColFilterOp::Eq, 100)],
                1usize,
            ),
            (
                vec![ColFilter::int(pid("p_i64"), ColFilterOp::Le, 0)],
                2usize,
            ),
            (
                vec![ColFilter::float(pid("p_f64"), ColFilterOp::Gt, 0.0)],
                1usize,
            ),
            (
                vec![ColFilter::date_days(pid("p_date"), ColFilterOp::Eq, 0)],
                1usize,
            ),
            (
                vec![ColFilter::timestamp_micros(
                    pid("p_ts"),
                    ColFilterOp::Ge,
                    1_000_000,
                    true,
                )],
                2usize,
            ),
            (
                vec![ColFilter::timestamp_micros(
                    pid("p_ts"),
                    ColFilterOp::Gt,
                    0,
                    false,
                )],
                2usize,
            ),
            (
                vec![ColFilter::boolean(pid("p_bool"), ColFilterOp::Eq, true)],
                2usize,
            ),
            (
                vec![
                    ColFilter::int(pid("p_i64"), ColFilterOp::Ge, 0),
                    ColFilter::boolean(pid("p_bool"), ColFilterOp::Eq, false),
                ],
                1usize,
            ),
        ];
        for (filters, want_rows) in filter_cases {
            let got: usize = scan_class_columns(
                &rete,
                record_cid,
                &projected[..2],
                &filters,
                None,
                TextMode::Lexical,
            )
            .map(|b| b.num_rows)
            .sum();
            assert_eq!(got, want_rows, "filter {filters:?} with_typed={with_typed}");
        }

        // Exercise `query_triples_projected` column subsets, pagination, named graphs, and missing patterns
        for cols in [
            &[][..],
            &[0][..],
            &[1, 2][..],
            &[3][..],
            &[4][..],
            &[0, 1, 2, 3, 4][..],
        ] {
            let mut cur = 0u64;
            let mut total = 0usize;
            loop {
                let (b, next, done) =
                    query_triples_projected(&rete, None, None, None, None, cols, cur, 5);
                total += b.num_rows;
                cur = next;
                if done {
                    break;
                }
            }
            assert!(total >= 30);
        }

        let (ng_b, _, ng_done) = query_triples_projected(
            &rete,
            Some("<http://ex/g1>"),
            None,
            None,
            None,
            &[0, 1, 2, 3, 4],
            0,
            10,
        );
        assert!(ng_done);
        assert_eq!(ng_b.num_rows, 1);
        assert_eq!(ng_b.o_lang[0].as_deref(), Some("fr"));

        let (miss_g, _, _) = query_triples_projected(
            &rete,
            Some("<http://ex/no_such_g>"),
            None,
            None,
            None,
            &[0],
            0,
            10,
        );
        assert_eq!(miss_g.num_rows, 0);

        let (miss_s, _, _) = query_triples_projected(
            &rete,
            None,
            Some("<http://ex/no_such_s>"),
            None,
            None,
            &[0],
            0,
            10,
        );
        assert_eq!(miss_s.num_rows, 0);
    }
}

#[test]
fn spatial_magic_properties_geosparql_and_errors() {
    let trig = r#"
        @prefix : <http://ex/> .
        @prefix geo: <http://www.opengis.net/ont/geosparql#> .

        :paris a :City ;
            geo:asWKT "POINT(2.3522 48.8566)"^^geo:wktLiteral ;
            :altGeom "POINT(2.35 48.85)"^^geo:wktLiteral .
        :lyon a :City ;
            geo:asWKT "POINT(4.8357 45.7640)"^^geo:wktLiteral .
        :route1 a :Route ;
            geo:asWKT "LINESTRING(2.0 48.0, 5.0 46.0)"^^geo:wktLiteral .
        :box1 a :Zone ;
            geo:asWKT "POLYGON((2.0 48.5, 2.7 48.5, 2.7 49.1, 2.0 49.1, 2.0 48.5))"^^geo:wktLiteral .
        :multi1 a :Cluster ;
            geo:asWKT "MULTIPOINT((2.36 48.86), (2.37 48.87))"^^geo:wktLiteral .
        :coll1 a :Collection ;
            geo:asWKT "GEOMETRYCOLLECTION(POINT(2.34 48.84), LINESTRING(2.30 48.80, 2.40 48.90))"^^geo:wktLiteral .
        :tokyo a :City ;
            geo:asWKT "POINT(139.6917 35.6895)"^^geo:wktLiteral .
        :g1 {
            :paris :inGraph "yes" .
        }
    "#;
    let quads = parse_trig(trig).unwrap();

    let mut ao = AssembleOptions::bindings();
    ao.with_pyramid = false;
    ao.spatial_index = true;
    let (v5, _) = assemble_dataset_opts(quads.clone(), &ao, |_, _| Vec::new());
    let spatial_bytes = finish_in_ram_with(v5, None, WriteOpts::default()).unwrap();
    let rete = Rete::open(&spatial_bytes).unwrap();
    assert!(rete.spatial_index().is_some());

    // 1. `fn#spatialIntersects`: WKT polygon, BOX(...) text, 4/5-arg numeric bbox, predicate filter, upstream BGP restrict
    assert!(
        select_count(
            &rete,
            r#"
            PREFIX geo: <http://www.opengis.net/ont/geosparql#>
            PREFIX rete: <https://w3id.org/rete/fn#>
            SELECT ?s ?g WHERE {
                (?s ?g) rete:spatialIntersects "POLYGON((1.5 48.0, 3.0 48.0, 3.0 49.5, 1.5 49.5, 1.5 48.0))"^^geo:wktLiteral
            }
            "#
        ) >= 5
    );
    assert_eq!(
        select_count(
            &rete,
            r#"
            PREFIX rete: <https://w3id.org/rete/fn#>
            SELECT ?s WHERE {
                ?s rete:spatialIntersects ("BOX(1.5 48.0, 3.0 49.5)" 2)
            }
            "#
        ),
        2
    );
    assert_eq!(
        select_count(
            &rete,
            r#"
            PREFIX rete: <https://w3id.org/rete/fn#>
            SELECT ?s ?g WHERE {
                (?s ?g) rete:spatialIntersects (<http://ex/altGeom> 1.5 48.0 3.0 49.5 5)
            }
            "#
        ),
        1
    );
    assert_eq!(
        select_count(
            &rete,
            r#"
            PREFIX rete: <https://w3id.org/rete/fn#>
            SELECT ?s ?g WHERE {
                ?s a <http://ex/City> .
                (?s ?g) rete:spatialIntersects (<http://www.opengis.net/ont/geosparql#asWKT> 1.5 48.0 3.0 49.5)
            }
            "#
        ),
        1
    );
    assert_eq!(
        select_count(
            &rete,
            r#"
            PREFIX rete: <https://w3id.org/rete/fn#>
            SELECT ?s ?g WHERE {
                { SELECT ?s WHERE { ?s a <http://ex/City> } }
                (?s ?g) rete:spatialIntersects "BOX(1.5 48.0, 3.0 49.5)"
            }
            "#
        ),
        2
    );

    // 2. `fn#spatialWithin`: WKT polygon and 4-arg numeric bbox
    assert!(
        select_count(
            &rete,
            r#"
            PREFIX rete: <https://w3id.org/rete/fn#>
            SELECT ?s ?g WHERE {
                (?s ?g) rete:spatialWithin (1.9 48.4 2.8 49.2)
            }
            "#
        ) >= 4
    );
    assert!(
        select_count(
            &rete,
            r#"
            PREFIX rete: <https://w3id.org/rete/fn#>
            SELECT ?s WHERE {
                ?s rete:spatialWithin "POLYGON((1.9 48.4, 2.8 48.4, 2.8 49.2, 1.9 49.2, 1.9 48.4))"
            }
            "#
        ) >= 2
    );

    // 3. `fn#spatialNear`: variable subject + distance output, and constant subject
    assert!(
        select_count(
            &rete,
            r#"
            PREFIX geo: <http://www.opengis.net/ont/geosparql#>
            PREFIX rete: <https://w3id.org/rete/fn#>
            SELECT ?s ?g ?d WHERE {
                (?s ?g ?d) rete:spatialNear ("POINT(2.3522 48.8566)"^^geo:wktLiteral 25000 10)
            }
            "#
        ) >= 4
    );
    assert_eq!(
        select_count(
            &rete,
            r#"
            PREFIX rete: <https://w3id.org/rete/fn#>
            SELECT ?g ?d WHERE {
                (<http://ex/paris> ?g ?d) rete:spatialNear (<http://ex/altGeom> "POINT(2.3522 48.8566)" 5000)
            }
            "#
        ),
        1
    );

    // 4. GeoSPARQL FILTER pushdown (`geof:sfIntersects`, `sfContains`, `sfWithin`, `geof:distance`,
    //    compound `&&`, nested `FILTER`, `UNION`, `OPTIONAL` LeftJoin, subquery `Join`, and Cartesian BGP)
    let geosparql_pushdown_queries = [
        r#"
        PREFIX geo: <http://www.opengis.net/ont/geosparql#>
        PREFIX geof: <http://www.opengis.net/def/function/geosparql/>
        SELECT ?s WHERE {
            ?s a <http://ex/City> ; geo:asWKT ?g .
            FILTER(geof:sfIntersects(?g, "POLYGON((1.5 48.0, 3.0 48.0, 3.0 49.5, 1.5 49.5, 1.5 48.0))"^^geo:wktLiteral) && ?s != <http://ex/tokyo>)
        }
        "#,
        r#"
        PREFIX geo: <http://www.opengis.net/ont/geosparql#>
        PREFIX geof: <http://www.opengis.net/def/function/geosparql/>
        SELECT ?s ?p WHERE {
            ?s ?p ?g .
            FILTER(geof:sfContains("POLYGON((1.5 48.0, 3.0 48.0, 3.0 49.5, 1.5 49.5, 1.5 48.0))"^^geo:wktLiteral, ?g))
        }
        "#,
        r#"
        PREFIX geo: <http://www.opengis.net/ont/geosparql#>
        PREFIX geof: <http://www.opengis.net/def/function/geosparql/>
        PREFIX uom: <http://www.opengis.net/def/uom/OGC/1.0/>
        SELECT ?s WHERE {
            ?s a <http://ex/City> ; geo:asWKT ?g .
            FILTER(10000 >= geof:distance("POINT(2.3522 48.8566)"^^geo:wktLiteral, ?g, uom:metre))
        }
        "#,
        r#"
        PREFIX geo: <http://www.opengis.net/ont/geosparql#>
        PREFIX geof: <http://www.opengis.net/def/function/geosparql/>
        SELECT ?s ?alt WHERE {
            ?s geo:asWKT ?g .
            OPTIONAL { ?s <http://ex/altGeom> ?alt . FILTER(?alt != ?g) }
            FILTER(geof:sfIntersects(?g, "POLYGON((1.5 48.0, 3.0 48.0, 3.0 49.5, 1.5 49.5, 1.5 48.0))"^^geo:wktLiteral))
        }
        "#,
        r#"
        PREFIX geo: <http://www.opengis.net/ont/geosparql#>
        PREFIX geof: <http://www.opengis.net/def/function/geosparql/>
        SELECT ?s WHERE {
            { ?s geo:asWKT ?g } UNION { ?s a <http://ex/City> ; <http://ex/altGeom> ?g }
            FILTER(geof:sfIntersects(?g, "POLYGON((1.5 48.0, 3.0 48.0, 3.0 49.5, 1.5 49.5, 1.5 48.0))"^^geo:wktLiteral))
        }
        "#,
        r#"
        PREFIX geo: <http://www.opengis.net/ont/geosparql#>
        PREFIX geof: <http://www.opengis.net/def/function/geosparql/>
        SELECT ?s WHERE {
            { SELECT ?s WHERE { ?s a <http://ex/City> } }
            ?s geo:asWKT ?g .
            FILTER(geof:sfIntersects(?g, "POLYGON((1.5 48.0, 3.0 48.0, 3.0 49.5, 1.5 49.5, 1.5 48.0))"^^geo:wktLiteral))
        }
        "#,
        r#"
        PREFIX geo: <http://www.opengis.net/ont/geosparql#>
        PREFIX geof: <http://www.opengis.net/def/function/geosparql/>
        SELECT ?s ?z WHERE {
            ?s geo:asWKT ?g .
            ?z a <http://ex/Zone> .
            FILTER(geof:sfIntersects(?g, "POLYGON((1.5 48.0, 3.0 48.0, 3.0 49.5, 1.5 49.5, 1.5 48.0))"^^geo:wktLiteral))
        }
        "#,
    ];
    for q in geosparql_pushdown_queries {
        assert!(select_count(&rete, q) >= 1, "expected >= 1 row for: {q}");
    }

    // 5. Spatial error branches
    let bad_spatial_queries = [
        "SELECT ?s WHERE { (?s ?s) <https://w3id.org/rete/fn#spatialIntersects> \"BOX(0 0, 1 1)\" }",
        "SELECT ?s WHERE { (?s ?g ?extra) <https://w3id.org/rete/fn#spatialIntersects> \"BOX(0 0, 1 1)\" }",
        "SELECT ?s WHERE { \"lit\" <https://w3id.org/rete/fn#spatialIntersects> \"BOX(0 0, 1 1)\" }",
        "SELECT ?s WHERE { ?s <https://w3id.org/rete/fn#spatialIntersects> (10.0 10.0 0.0 0.0) }",
        "SELECT ?s WHERE { ?s <https://w3id.org/rete/fn#spatialIntersects> (\"BOX(0 0, 1 1)\" 0) }",
        "SELECT ?s WHERE { ?s <https://w3id.org/rete/fn#spatialNear> (\"POINT(0 0)\" -5) }",
        "SELECT ?s WHERE { ?s <https://w3id.org/rete/fn#spatialNear> (\"NOT_WKT\" 100) }",
        "SELECT ?s WHERE { GRAPH <http://ex/g1> { ?s <https://w3id.org/rete/fn#spatialIntersects> \"BOX(0 0, 1 1)\" } }",
    ];
    for q in bad_spatial_queries {
        assert!(eval_query(&rete, q).is_err(), "expected error for: {q}");
    }

    // Non-spatial file and Delta-overlaid file must cleanly refuse `fn#spatialIntersects`
    let mut ao_no_sp = AssembleOptions::bindings();
    ao_no_sp.with_pyramid = false;
    let (v5_no_sp, _) = assemble_dataset_opts(quads, &ao_no_sp, |_, _| Vec::new());
    let rete_no_sp =
        Rete::open(&finish_in_ram_with(v5_no_sp, None, WriteOpts::default()).unwrap()).unwrap();
    assert!(eval_query(
        &rete_no_sp,
        "SELECT ?s WHERE { ?s <https://w3id.org/rete/fn#spatialIntersects> \"BOX(0 0, 5 5)\" }"
    )
    .is_err());

    let mut delta = Delta::new();
    delta.add((
        "<http://ex/new>".into(),
        "<http://ex/p>".into(),
        "\"v\"".into(),
        None,
    ));
    let overlaid = Rete::open(&spatial_bytes)
        .unwrap()
        .with_delta(&delta)
        .unwrap();
    assert!(eval_query(
        &overlaid,
        "SELECT ?s WHERE { ?s <https://w3id.org/rete/fn#spatialIntersects> \"BOX(0 0, 5 5)\" }"
    )
    .is_err());
}

#[test]
fn vector_index_metrics_quants_queries_and_errors() {
    assert_eq!(VectorMetric::parse("cosine"), Some(VectorMetric::Cosine));
    assert_eq!(VectorMetric::parse("COS"), Some(VectorMetric::Cosine));
    assert_eq!(VectorMetric::parse("l2"), Some(VectorMetric::L2));
    assert_eq!(VectorMetric::parse("euclidean"), Some(VectorMetric::L2));
    assert_eq!(VectorMetric::parse("dot"), Some(VectorMetric::Dot));
    assert_eq!(
        VectorMetric::parse("inner_product"),
        Some(VectorMetric::Dot)
    );
    assert_eq!(VectorMetric::parse("unknown"), None);
    assert!(VectorMetric::Cosine.higher_is_better());
    assert!(!VectorMetric::L2.higher_is_better());
    assert_eq!(VectorMetric::Dot.as_str(), "dot");

    assert_eq!(VectorQuant::parse("sq8"), Some(VectorQuant::Sq8));
    assert_eq!(VectorQuant::parse("int8"), Some(VectorQuant::Sq8));
    assert_eq!(VectorQuant::parse("f32"), Some(VectorQuant::F32));
    assert_eq!(VectorQuant::parse("raw"), Some(VectorQuant::F32));
    assert_eq!(VectorQuant::parse("fp16"), None);
    assert_eq!(VectorQuant::Sq8.as_str(), "sq8");
    assert_eq!(VectorQuant::F32.as_str(), "f32");

    assert_eq!(parse_json_vector("[]"), Some(vec![]));
    assert_eq!(
        parse_json_vector("[1.0, -2.5, 3]"),
        Some(vec![1.0, -2.5, 3.0])
    );
    assert_eq!(parse_json_vector("[1.0, ]"), None);
    assert_eq!(
        parse_query_vector("\"[0.5, 0.25]\"^^<https://w3id.org/rete/ns#vector>"),
        Some(vec![0.5, 0.25])
    );

    let mut quads: Vec<RawQuad> = Vec::new();
    for i in 0..64usize {
        let s = format!("<http://ex/vec_{i}>");
        let cls = if i % 2 == 0 {
            "<http://ex/EvenDoc>"
        } else {
            "<http://ex/OddDoc>"
        };
        quads.push((
            s.clone(),
            "<http://www.w3.org/1999/02/22-rdf-syntax-ns#type>".into(),
            cls.into(),
            None,
        ));
        let mut coords = [0.0f32; 8];
        coords[i % 8] = 1.0 + (i as f32) * 0.01;
        coords[(i + 1) % 8] = 0.25;
        let json = format!(
            "[{:.3},{:.3},{:.3},{:.3},{:.3},{:.3},{:.3},{:.3}]",
            coords[0], coords[1], coords[2], coords[3], coords[4], coords[5], coords[6], coords[7]
        );
        quads.push((
            s.clone(),
            "<http://ex/emb>".into(),
            format!("\"{json}\"^^<https://w3id.org/rete/ns#vector>"),
            None,
        ));
        quads.push((
            s,
            "<http://ex/customJsonEmb>".into(),
            format!("\"{json}\""),
            None,
        ));
    }
    quads.push((
        "<http://ex/vec_0>".into(),
        "<http://ex/inNamed>".into(),
        "\"1\"".into(),
        Some("<http://ex/g1>".into()),
    ));

    for (metric, quant) in [
        (VectorMetric::Cosine, VectorQuant::Sq8),
        (VectorMetric::L2, VectorQuant::F32),
        (VectorMetric::Dot, VectorQuant::Sq8),
    ] {
        let vopts = VectorIndexOptions {
            metric,
            quant,
            predicates: vec![
                "http://ex/customJsonEmb".into(),
                "<http://ex/customJsonEmb>".into(),
            ],
        };
        assert_eq!(
            vopts.normalized_predicate_tokens(),
            vec!["<http://ex/customJsonEmb>".to_string()]
        );

        let mut ao = AssembleOptions::bindings();
        ao.with_pyramid = false;
        ao.vector_index = Some(&vopts);
        let (v5, _) = assemble_dataset_opts(quads.clone(), &ao, |_, _| Vec::new());
        let bytes = finish_in_ram_with(v5, None, WriteOpts::default()).unwrap();
        let rete = Rete::open(&bytes).unwrap();
        assert!(rete.vector_index().is_some());

        // 1-var default k, 2-var with k, 3-var with predicate + nprobe + Jena alias, constant subject, BGP join
        assert_eq!(
            select_count(
                &rete,
                "SELECT ?s WHERE { ?s <https://w3id.org/rete/fn#nearest> \"[1,0.25,0,0,0,0,0,0]\" }"
            ),
            10
        );
        assert_eq!(
            select_count(
                &rete,
                "SELECT ?s ?sc WHERE { (?s ?sc) <https://w3id.org/rete/fn#nearest> (\"[1,0.25,0,0,0,0,0,0]\" 5) }"
            ),
            5
        );
        assert_eq!(
            select_count(
                &rete,
                "SELECT ?s ?sc ?v WHERE { (?s ?sc ?v) <http://jena.apache.org/vec#nearest> (<http://ex/emb> \"[1,0.25,0,0,0,0,0,0]\"^^<https://w3id.org/rete/ns#vector> 4 4) }"
            ),
            4
        );
        assert_eq!(
            select_count(
                &rete,
                "SELECT ?sc WHERE { (<http://ex/vec_0> ?sc) <https://w3id.org/rete/fn#nearest> (<http://ex/emb> \"[1,0.25,0,0,0,0,0,0]\" 64 8) }"
            ),
            1
        );
        assert!(
            select_count(
                &rete,
                "SELECT ?s ?sc WHERE { ?s a <http://ex/EvenDoc> . (?s ?sc) <https://w3id.org/rete/fn#nearest> (<http://ex/customJsonEmb> \"[1,0.25,0,0,0,0,0,0]\" 6 4) }"
            ) >= 1
        );

        // Vector error rejections
        let bad_vec_queries = [
            "SELECT ?s WHERE { ?s <https://w3id.org/rete/fn#nearest> \"[1, 2]\" }",
            "SELECT ?s WHERE { ?s <https://w3id.org/rete/fn#nearest> (\"[1,0,0,0,0,0,0,0]\" 0) }",
            "SELECT ?s WHERE { ?s <https://w3id.org/rete/fn#nearest> (\"[1,0,0,0,0,0,0,0]\" 5 0) }",
            "SELECT ?s WHERE { (?s ?s) <https://w3id.org/rete/fn#nearest> (\"[1,0,0,0,0,0,0,0]\" 5) }",
            "SELECT ?s WHERE { GRAPH <http://ex/g1> { ?s <https://w3id.org/rete/fn#nearest> \"[1,0,0,0,0,0,0,0]\" } }",
        ];
        for q in bad_vec_queries {
            assert!(eval_query(&rete, q).is_err(), "expected error for: {q}");
        }
    }
}

#[test]
fn union_default_graph_clustered_and_parallel() {
    struct ThreadReset(usize);
    impl Drop for ThreadReset {
        fn drop(&mut self) {
            set_query_threads(self.0);
        }
    }
    let _guard = ThreadReset(rete_core::query::query_threads());

    // Build both empty-default-graph and non-empty-default-graph quad files, with and without class clustering
    for (include_default, clustered) in [(false, false), (true, false), (true, true)] {
        let mut quads = Vec::new();
        for i in 0..30usize {
            let s = format!("<http://ex/n{i}>");
            let cls = if i % 2 == 0 {
                "<http://ex/Alpha>"
            } else {
                "<http://ex/Beta>"
            };
            if include_default && i < 15 {
                quads.push((
                    s.clone(),
                    "<http://www.w3.org/1999/02/22-rdf-syntax-ns#type>".into(),
                    cls.into(),
                    None,
                ));
                quads.push((
                    s.clone(),
                    "<http://ex/val>".into(),
                    format!("\"{i}\""),
                    None,
                ));
            }
            let g = format!("<http://ex/g{}>", i % 3);
            quads.push((
                s.clone(),
                "<http://www.w3.org/1999/02/22-rdf-syntax-ns#type>".into(),
                cls.into(),
                Some(g.clone()),
            ));
            quads.push((s, "<http://ex/val>".into(), format!("\"{i}\""), Some(g)));
        }

        let mut ao = AssembleOptions::bindings();
        ao.with_pyramid = false;
        ao.graph_layout = GraphLayout::Quad;
        let (v5, _) = assemble_dataset_opts(quads, &ao, |_, _| Vec::new());
        let wopts = if clustered {
            WriteOpts::default().with_cluster(Some(ClusterOpts::default()))
        } else {
            WriteOpts::default().with_cluster(None)
        };
        let bytes = finish_in_ram_with(v5, None, wopts).unwrap();
        let rete = Rete::open(&bytes).unwrap();

        for threads in [1usize, 2usize] {
            set_query_threads(threads);
            let out = eval_query_with(
                &rete,
                "SELECT ?s ?v WHERE { ?s a <http://ex/Alpha> ; <http://ex/val> ?v }",
                QueryOpts {
                    union_default_graph: true,
                    ..QueryOpts::default()
                },
            )
            .unwrap();
            if let QueryOutput::Select(_, sols) = out {
                assert_eq!(
                    sols.len(),
                    15,
                    "include_default={include_default} clustered={clustered} threads={threads}"
                );
            } else {
                panic!("expected Select");
            }
        }

        // Also exercise `GraphScope::Union` edge extraction over `UnionOverlay`!
        let union_csr = edges::csr(
            &rete,
            &EdgeSpec::new().graph(GraphScope::Union),
            CsrOpts {
                ids: IdSpace::Dense,
                direction: Direction::Out,
                simple: true,
            },
        )
        .unwrap();
        assert_eq!(union_csr.indices.len(), 30);
    }

    // Multi-tile quad union scan under 4 threads (`GROUP BY` parallel tile slicing over `UnionOverlay`)
    let mut big_quads = Vec::with_capacity(2400);
    for i in 0..800usize {
        let s = format!("<http://example.org/long/entity/identifier/number/{i:05}>");
        let cls = if i % 2 == 0 {
            "<http://example.org/ClassEven>"
        } else {
            "<http://example.org/ClassOdd>"
        };
        if i < 200 {
            big_quads.push((
                s.clone(),
                "<http://www.w3.org/1999/02/22-rdf-syntax-ns#type>".into(),
                cls.into(),
                None,
            ));
        }
        let g = format!("<http://example.org/named/graph/{}>", i % 8);
        big_quads.push((
            s.clone(),
            "<http://www.w3.org/1999/02/22-rdf-syntax-ns#type>".into(),
            cls.into(),
            Some(g.clone()),
        ));
        big_quads.push((
            s,
            "<http://example.org/payload>".into(),
            format!("\"payload-text-for-multi-tile-quad-index-{i:05}\""),
            Some(g),
        ));
    }
    let mut ao_big = AssembleOptions::bindings();
    ao_big.with_pyramid = false;
    ao_big.graph_layout = GraphLayout::Quad;
    let (v5_big, _) = assemble_dataset_opts(big_quads, &ao_big, |_, _| Vec::new());
    let rete_big =
        Rete::open(&finish_in_ram_with(v5_big, None, WriteOpts::default()).unwrap()).unwrap();
    set_query_threads(4);
    if let QueryOutput::Select(_, grp_rows) = eval_query_with(
        &rete_big,
        "SELECT ?c (COUNT(?s) AS ?n) WHERE { ?s a ?c ; <http://example.org/payload> ?p } GROUP BY ?c ORDER BY ?c",
        QueryOpts {
            union_default_graph: true,
            ..QueryOpts::default()
        },
    )
    .unwrap()
    {
        assert_eq!(grp_rows.len(), 2);
    } else {
        panic!("expected Select");
    }
}

#[test]
fn sparql_aggregates_and_gql_surface_edges() {
    let trig = r#"
        @prefix : <http://ex/> .
        :a a :Person ; :dept "eng" ; :salary 100 ; :bonus 10.5 ; :tag "rust" , "rdf" ; :knows :b .
        :b a :Person ; :dept "eng" ; :salary 100 ; :bonus 20.5 ; :tag "rust" ; :knows :c .
        :c a :Person ; :dept "res" ; :salary 250 ; :bonus 30.0 ; :tag "owl" ; :knows :a .
    "#;
    let mut ao = AssembleOptions::bindings();
    ao.with_pyramid = false;
    let (v5, _) = assemble_dataset_opts(parse_trig(trig).unwrap(), &ao, |_, _| Vec::new());
    let rete = Rete::open(&finish_in_ram_with(v5, None, WriteOpts::default()).unwrap()).unwrap();

    // Grouped & ungrouped DISTINCT aggregates (`COUNT`, `SUM`, `AVG`, `MIN`, `MAX`, `SAMPLE`, `GROUP_CONCAT`, `HAVING`)
    let agg_queries = [
        r#"
        PREFIX : <http://ex/>
        SELECT ?d
               (COUNT(DISTINCT ?sal) AS ?cd)
               (SUM(DISTINCT ?sal) AS ?sd)
               (AVG(DISTINCT ?sal) AS ?ad)
               (MIN(?bon) AS ?mn)
               (MAX(?bon) AS ?mx)
               (SAMPLE(?t) AS ?smp)
               (GROUP_CONCAT(DISTINCT ?t ; SEPARATOR = "|") AS ?gc)
        WHERE {
            ?p a :Person ; :dept ?d ; :salary ?sal ; :bonus ?bon ; :tag ?t .
        }
        GROUP BY ?d
        HAVING (COUNT(?p) >= 1 && SUM(?sal) > 50)
        ORDER BY ?d
        "#,
        r#"
        PREFIX : <http://ex/>
        SELECT (COUNT(DISTINCT ?t) AS ?ct)
               (SUM(DISTINCT ?bon) AS ?sb)
               (AVG(DISTINCT ?bon) AS ?ab)
               (GROUP_CONCAT(?d ; SEPARATOR = ",") AS ?all_d)
        WHERE {
            ?p a :Person ; :dept ?d ; :bonus ?bon ; :tag ?t .
        }
        "#,
    ];
    for q in agg_queries {
        assert!(select_count(&rete, q) >= 1);
    }

    // ISO GQL language features & refused-construct error branches
    let gql_ok = [
        "MATCH (p:Person)-[e:knows]->(q:Person) WHERE p.salary >= 100 RETURN p, type(e) AS t, q.dept AS d ORDER BY d DESC SKIP 1 LIMIT 2",
        "MATCH (p:Person)~[:knows]~(q:Person) RETURN DISTINCT p",
        "MATCH (p:Person)-[:knows]->{1,3}(q:Person) FILTER p <> q RETURN COUNT(q) AS c",
        "MATCH (p:Person)-[:knows]->+(q:Person) RETURN DISTINCT q",
        "MATCH (p:Person)-[:knows]->?(q:Person) RETURN COUNT(q) AS c",
        "MATCH (p:Person)-[:knows*1..2]->(q:Person) RETURN COUNT(q) AS c",
        "MATCH (p:Person|Person) WHERE p.dept IN ['eng', 'res'] AND p.dept CONTAINS 'n' AND p.dept STARTS WITH 'e' AND p.dept ENDS WITH 'g' RETURN p.dept || '!' AS s, DATE '2024-05-01' AS dt, DATETIME '2024-05-01T00:00:00Z' AS ts",
        "MATCH (p:Person&Person WHERE p.salary >= 100) MATCH (p {dept: 'eng'}) RETURN upper(p.dept) AS u, lower(p.dept) AS l, coalesce(p.dept, 'x') AS co",
        "MATCH (p:Person) OPTIONAL MATCH (p)-[:`http://ex/missing`]->(x) FILTER x IS NULL LET doubled = p.salary * 2 RETURN p.dept, SUM(p.salary) AS s, AVG(p.bonus) AS a, MIN(doubled) AS mn, MAX(doubled) AS mx",
    ];
    for g in gql_ok {
        let out = rete_core::gql::eval_gql(&rete, g).unwrap();
        if let QueryOutput::Select(_, rows) = out {
            assert!(!rows.is_empty(), "expected rows for GQL: {g}");
        }
    }
    for bad_gql in [
        "",
        "MATCH (a",
        "RETURN",
        "MATCH (a)-[:knows]->{5,2}(b) RETURN a",
        "MATCH (p:Person)-[:notInSchema]->(x) RETURN p",
        "MATCH (p:Person) FOR x IN [1, 2] RETURN x",
        "MATCH (n) WITH n RETURN n",
        "CALL foo() YIELD x RETURN x",
        "MATCH (n {dept: $x}) RETURN n",
        "MATCH (n:!Person) RETURN n",
        "MATCH (n:%) RETURN n",
        "MATCH (n:Person&Person|Person) RETURN n",
        "MATCH (a)-[:knows&dept]->(b) RETURN b",
        "MATCH p = (a)-[:knows]->(b) RETURN p",
        "MATCH TRAIL (a)-[:knows]->+(b) RETURN b",
        "MATCH ANY SHORTEST (a)-[:knows]->+(b) RETURN b",
        "MATCH ((a)-[:knows]->(b)){2} RETURN b",
        "MATCH (a)-[:knows {since: 2020}]->(b) RETURN b",
        "MATCH (a)-[e:knows]->(b) RETURN e",
        "MATCH (n:Person) RETURN CASE WHEN true THEN 1 END",
    ] {
        assert!(
            rete_core::gql::eval_gql(&rete, bad_gql).is_err(),
            "expected error for GQL: {bad_gql}"
        );
    }

    // SHACL `ReteGraph` view (`objects`, `subjects_with`, `subjects_of`, `objects_of`, `predicates_for_subject`, `all_nodes`)
    let shapes_ttl = r#"
        @prefix sh: <http://www.w3.org/ns/shacl#> .
        @prefix : <http://ex/> .
        @prefix rdf: <http://www.w3.org/1999/02/22-rdf-syntax-ns#> .
        @prefix xsd: <http://www.w3.org/2001/XMLSchema#> .

        :PersonShape a sh:NodeShape ;
            sh:targetClass :Person ;
            sh:targetSubjectsOf :knows ;
            sh:targetObjectsOf :knows ;
            sh:closed true ;
            sh:ignoredProperties ( rdf:type :bonus :tag :knows ) ;
            sh:property [
                sh:path :dept ;
                sh:minCount 1 ;
                sh:maxCount 1 ;
                sh:pattern "^(eng|res)$" ;
                sh:flags "i" ;
                sh:in ( "eng" "res" )
            ] ;
            sh:property [
                sh:path ( [ sh:inversePath :knows ] :salary ) ;
                sh:minInclusive 50 ;
                sh:maxInclusive 200 ;
                sh:severity sh:Warning
            ] ;
            sh:xone (
                [ sh:property [ sh:path :dept ; sh:hasValue "eng" ] ]
                [ sh:property [ sh:path :dept ; sh:hasValue "res" ] ]
            ) .
    "#;
    assert!(rete_core::validation::ShaclShapes::parse_turtle("@prefix broken").is_err());
    let shapes = rete_core::validation::ShaclShapes::parse_turtle(shapes_ttl).unwrap();
    let report = rete_core::validation::validate_shacl(
        &rete_core::validation::ReteGraph::new(&rete),
        &shapes,
    );
    // `:c` has `:salary 250 > 200` on inverse `:knows` -> 1 Warning violation (`conforms == false` or results >= 1)
    assert!(!report.results.is_empty());

    // Manifest v1 error branches
    for bad_m in [
        "not json",
        "{}",
        r#"{"rete_manifest": 99}"#,
        r#"{"rete_manifest": 1}"#,
        r#"{"rete_manifest": 1, "name": "g"}"#,
        r#"{"rete_manifest": 1, "name": "g", "generation": 0}"#,
        r#"{"rete_manifest": 1, "name": "g", "generation": 0, "log": [{}]}"#,
        r#"{"rete_manifest": 1, "name": "g", "generation": 0, "log": [{"adds": {"url": "a.rete", "size": 10, "blake3_16": "nothex"}}]}"#,
    ] {
        assert!(rete_core::manifest::Manifest::parse(bad_m).is_err());
    }
}

#[test]
fn id64_hybrid_sparse_blocks_and_queries() {
    // 1. Empty and fat (> 64 B-groups) `TripleBlock64Builder` + `ZoneMap64`
    let empty_b = TripleBlock64Builder::new();
    assert!(empty_b.is_empty());
    assert_eq!(empty_b.len(), 0);
    let empty_raw = empty_b.build();
    let empty_blk = TripleBlock64::parse(&empty_raw).unwrap();
    assert_eq!(empty_blk.zone().count, 0);

    let mut fat_b = TripleBlock64Builder::new();
    let high_a = (1u64 << 33) + 7;
    for b_id in 1..=80u64 {
        fat_b.push((high_a, b_id, (1u64 << 34) + b_id));
    }
    assert_eq!(fat_b.len(), 80);
    let fat_raw = fat_b.build();
    let fat_blk = TripleBlock64::parse(&fat_raw).unwrap();
    assert!(fat_blk.zone().may_contain(Some(high_a), Some(40), None));
    assert!(!fat_blk.zone().may_contain(Some(high_a + 1), None, None));
    assert_eq!(fat_blk.scan(Some(high_a), Some(55), None).count(), 1);

    // 2. Error branches in `build_hybrid_v06`
    let bad_empty_chunk = build_hybrid_v06(
        [
            (
                16,
                vec![SparseChunkSpec {
                    first_run: 0,
                    terms: vec![],
                }],
            ),
            (16, vec![]),
            (16, vec![]),
            (16, vec![]),
        ],
        &[],
        PermSet::CORE,
        0,
    );
    assert!(bad_empty_chunk.is_err());

    let bad_unsorted = build_hybrid_v06(
        [
            (
                16,
                vec![SparseChunkSpec {
                    first_run: 0,
                    terms: vec!["<http://ex/z>".into(), "<http://ex/a>".into()],
                }],
            ),
            (16, vec![]),
            (16, vec![]),
            (16, vec![]),
        ],
        &[],
        PermSet::CORE,
        0,
    );
    assert!(bad_unsorted.is_err());

    let bad_widths = build_hybrid_v06(
        [(16, vec![]), (16, vec![]), (16, vec![]), (16, vec![])],
        &[],
        PermSet::CORE,
        0xFF,
    );
    assert!(bad_widths.is_err());

    // 3. Build a real sparse >2^32 64-bit `.rete` image and run BGP joins + OWL 2 QL reasoning!
    let ri = 16u32;
    let high_run = ((1u64 << 32) / u64::from(ri)) + 10;
    let high_base_id = high_run * u64::from(ri) + 1; // > u32::MAX!

    let shared_specs = vec![
        SparseChunkSpec {
            first_run: 0,
            terms: vec![
                "<http://ex/Agent>".into(),
                "<http://ex/Person>".into(),
                "<http://ex/alice>".into(),
            ],
        },
        SparseChunkSpec {
            first_run: high_run,
            terms: vec![
                "<http://ex/bob_high64>".into(),
                "<http://ex/carol_high64>".into(),
            ],
        },
    ];
    let obj_terms: Vec<String> = (0..120usize)
        .map(|k| format!("\"high-tag-payload-{k:04}-padding-for-1kib-header\""))
        .collect();
    let obj_specs = vec![SparseChunkSpec {
        first_run: 0,
        terms: obj_terms,
    }];
    let pred_specs = vec![SparseChunkSpec {
        first_run: 0,
        terms: vec![
            "<http://ex/knows>".into(),
            "<http://ex/tag>".into(),
            "<http://www.w3.org/1999/02/22-rdf-syntax-ns#type>".into(),
            "<http://www.w3.org/2000/01/rdf-schema#subClassOf>".into(),
        ],
    }];

    // IDs:
    // Shared: 1 = :Agent, 2 = :Person, 3 = :alice, high_base_id = :bob_high64, high_base_id + 1 = :carol_high64
    // Object-only starts at shared_count + 1 = (high_base_id + 1) + 1 = high_base_id + 2 ("high-tag")
    // Predicates: 1 = :knows, 2 = :tag, 3 = rdf:type, 4 = rdfs:subClassOf
    let id_agent = 1u64;
    let id_person = 2u64;
    let id_alice = 3u64;
    let id_bob = high_base_id;
    let id_carol = high_base_id + 1;
    let id_lit = high_base_id + 2;

    let triples64 = vec![
        (id_person, 4, id_agent), // :Person rdfs:subClassOf :Agent
        (id_alice, 3, id_person), // :alice a :Person
        (id_bob, 3, id_person),   // :bob_high64 a :Person
        (id_alice, 1, id_bob),    // :alice :knows :bob_high64
        (id_bob, 1, id_carol),    // :bob_high64 :knows :carol_high64
        (id_carol, 2, id_lit),    // :carol_high64 :tag "high-tag"
    ];

    let bytes64 = build_hybrid_v06(
        [
            (ri, shared_specs),
            (ri, vec![]),
            (ri, obj_specs),
            (ri, pred_specs),
        ],
        &triples64,
        PermSet::CORE,
        0,
    )
    .unwrap();
    assert!(verify(&bytes64).unwrap());
    assert!(verify_ranged(&SliceReader::new(&bytes64)).unwrap());

    let r_res = Rete::open(&bytes64).unwrap();
    let r_lazy =
        Rete::open_ranged_lazy(rete_core::reader::BytesReader(Arc::from(bytes64))).unwrap();

    for r in [&r_res, &r_lazy] {
        assert!(r.index64().is_some());
        // 3-hop ProbeJoin64 across IDs > 2^32!
        assert_eq!(
            select_count(
                r,
                "SELECT ?a ?b ?c ?t WHERE { ?a <http://ex/knows> ?b . ?b <http://ex/knows> ?c . ?c <http://ex/tag> ?t }"
            ),
            1
        );
        // OWL 2 QL reasoned query (`DistinctUnion` over `Index64`)!
        if let QueryOutput::Select(_, rows) =
            eval_query_reasoned(r, "SELECT ?x WHERE { ?x a <http://ex/Agent> }").unwrap()
        {
            assert_eq!(rows.len(), 2);
        } else {
            panic!("expected Select");
        }
    }
}

#[test]
fn paged_csr_fsst_blobs_triple_terms_and_extbuild_trace() {
    // 1. FSST multi-window `train_from_reader` (> 64 KiB) + small-chunk raw passthrough + bounded error
    let empty_st = SymbolTable::empty();
    assert_eq!(
        fsst::decompress(&empty_st.encode_chunk(b"tiny")).unwrap(),
        b"tiny"
    );
    let mut big_corpus = Vec::with_capacity(90 * 1024);
    for i in 0..2200usize {
        big_corpus.extend_from_slice(
            format!("<http://example.org/ontology/entity_{i:05}> \"label {i}\"@en\n").as_bytes(),
        );
    }
    let st_slice = SymbolTable::train_from_slice(&big_corpus);
    let st_reader =
        SymbolTable::train_from_reader(big_corpus.len() as u64, &mut Cursor::new(&big_corpus))
            .unwrap();
    let chunk_a = st_slice.encode_chunk(&big_corpus[..8192]);
    let chunk_b = st_reader.encode_chunk(&big_corpus[..8192]);
    assert_eq!(chunk_a, chunk_b);
    assert_eq!(fsst::frame_raw_len(&chunk_a).unwrap(), 8192);
    assert!(fsst::decompress_bounded(&chunk_a, 100).is_err());
    assert_eq!(
        fsst::decompress_bounded(&chunk_a, 8192).unwrap(),
        &big_corpus[..8192]
    );

    // 2. Regression test for `0x09` `DictCodec::Fsst` + `elide_triple_term_strings(true)` tiny mixed dictionary
    //    AND nested unasserted `aux` triple terms!
    let mut tt_quads: Vec<RawQuad> = Vec::new();
    for i in 0..25usize {
        tt_quads.push((
            format!("<http://ex/s_{i}>"),
            "<http://ex/num>".into(),
            format!("\"{i}\"^^<http://www.w3.org/2001/XMLSchema#integer>"),
            None,
        ));
    }
    tt_quads.push((
        "<http://ex/s_0>".into(),
        "<http://ex/claims>".into(),
        "<<<<<http://ex/unseen_s> <http://ex/unseen_p> \"unseen_val\">> <http://ex/meta_p> <http://ex/unseen_o>>>".into(),
        None,
    ));

    let v09_fsst_bytes =
        test_overrides::with_local_opts(Some(DictCodec::Fsst), Some(4096), Some(true), || {
            let mut ao = AssembleOptions::bindings();
            ao.with_pyramid = false;
            ao.perms = PermSet::POS_OSP;
            let (v5, _) = assemble_dataset_opts(tt_quads.clone(), &ao, |_, _| Vec::new());
            finish_in_ram_with(
                v5,
                None,
                WriteOpts::default()
                    .with_shapes(Some(ShapeOpts::default()))
                    .with_typed_values(true)
                    .with_elide_triple_term_strings(true),
            )
        })
        .unwrap();
    assert!(verify(&v09_fsst_bytes).unwrap());
    let r09 = Rete::open(&v09_fsst_bytes).unwrap();
    let dumped: BTreeSet<_> = r09
        .dump(None)
        .into_iter()
        .map(|(s, p, o)| (s, p, o, None))
        .collect();
    let expected: BTreeSet<_> = tt_quads.into_iter().collect();
    assert_eq!(dumped, expected);

    // 3. Blob path validation (`--blobs-dir` security guards) + `fn#blobSize` / `blobType` / `blobRef`
    let tmp = std::env::temp_dir().join(format!("rete-cov09-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&tmp);
    let blobs_dir = tmp.join("blobs");
    std::fs::create_dir_all(&blobs_dir).unwrap();
    let mut jpeg_bytes = vec![0xFF, 0xD8, 0xFF, 0xE0];
    jpeg_bytes.resize(300, 0x42);
    std::fs::write(blobs_dir.join("photo.jpg"), &jpeg_bytes).unwrap();

    let canon_dir = canonicalize_blobs_dir(&blobs_dir).unwrap();
    assert!(canonicalize_blobs_dir(&blobs_dir.join("photo.jpg")).is_err());
    assert_eq!(
        file_lexical("\"photo.jpg\"^^<https://w3id.org/rete/ns#file>"),
        Some("photo.jpg")
    );
    assert!(resolve_blob_file(&canon_dir, "photo.jpg").is_ok());
    assert!(resolve_blob_file(&canon_dir, "").is_err());
    assert!(resolve_blob_file(&canon_dir, "../escape.bin").is_err());
    assert!(resolve_blob_file(&canon_dir, "/etc/passwd").is_err());
    assert!(resolve_blob_file(&canon_dir, "C:\\Windows\\win.ini").is_err());

    // 4. Paged CSR (`both` and `forward_only`) + `Collector::start_sampling_rss` around `extbuild::build_external`
    let small_inline_b64 = b64_encode(b"tiny");
    let mut ext_quads: Vec<RawQuad> = Vec::new();
    for i in 0..40usize {
        let s = format!("<http://ex/node_{i}>");
        let t = format!("<http://ex/node_{}>", (i + 1) % 40);
        ext_quads.push((
            s.clone(),
            "<http://www.w3.org/1999/02/22-rdf-syntax-ns#type>".into(),
            "<http://ex/Vertex>".into(),
            None,
        ));
        ext_quads.push((s.clone(), "<http://ex/edge>".into(), t, None));
        ext_quads.push((
            s.clone(),
            "<http://www.w3.org/2000/01/rdf-schema#label>".into(),
            format!("\"Vertex label {i}\"@en"),
            None,
        ));
        ext_quads.push((
            s.clone(),
            "<http://www.opengis.net/ont/geosparql#asWKT>".into(),
            format!(
                "\"POINT({}.0 {}.0)\"^^<http://www.opengis.net/ont/geosparql#wktLiteral>",
                i,
                i % 20
            ),
            None,
        ));
        ext_quads.push((
            s,
            "<http://ex/vec>".into(),
            format!(
                "\"[{:.2}, {:.2}, {:.2}, {:.2}]\"^^<https://w3id.org/rete/ns#vector>",
                (i % 5) as f32 * 0.2 + 0.1,
                0.3,
                0.4,
                0.5
            ),
            None,
        ));
    }
    ext_quads.push((
        "<http://ex/node_0>".into(),
        "<http://ex/media>".into(),
        "\"photo.jpg\"^^<https://w3id.org/rete/ns#file>".into(),
        None,
    ));
    ext_quads.push((
        "<http://ex/node_1>".into(),
        "<http://ex/media>".into(),
        format!("\"{small_inline_b64}\"^^<http://www.w3.org/2001/XMLSchema#base64Binary>"),
        None,
    ));
    ext_quads.push((
        "<http://ex/node_0>".into(),
        "<http://ex/ng_pred>".into(),
        "\"in_g\"".into(),
        Some("<http://ex/g_ext>".into()),
    ));

    for p in Phase::ALL {
        assert!(!p.as_str().is_empty());
    }
    let collector = Collector::start_sampling_rss();
    let _ = collector.samples_rss();
    build_trace::lap(Phase::Parse);

    let out_path = tmp.join("ext_multimodal.rete");
    let eopts = ExternalBuildOptions {
        blobs: Some(64),
        blobs_dir: Some(canon_dir),
        spatial_index: true,
        vector_index: Some(VectorIndexOptions::default()),
        csr: Some(CsrBuildOpts {
            reverse: true,
            page_bytes: 256,
        }),
        label_index: true,
        schema: true,
        text_index: Some(TextIndexScope::default()),
        ..Default::default()
    };

    let stats = build_external(
        |emit| {
            for q in &ext_quads {
                emit(q.clone())?;
            }
            Ok::<(), ExtBuildError>(())
        },
        &out_path,
        eopts,
    )
    .unwrap();
    assert!(stats.statements >= 200);
    let trace = collector.snapshot();
    assert!(!trace.phases.is_empty());
    let _ = trace.counter("chunks");
    drop(collector);

    let ext_bytes = std::fs::read(&out_path).unwrap();
    assert!(verify(&ext_bytes).unwrap());
    let ext_rete = Rete::open(&ext_bytes).unwrap();
    assert!(ext_rete.has_csr());
    let pcsr = ext_rete.paged_csr().unwrap();
    assert!(!format!("{pcsr:?}").is_empty());
    // `:node_0..:node_39` + `<http://ex/Vertex>` = 41 dense nodes; 40 `:edge` + 40 `rdf:type` = 80 edges!
    assert_eq!(pcsr.n_nodes(), 41);
    assert_eq!(pcsr.n_edges(), 80);
    assert!(pcsr.has_reverse());
    assert!(pcsr.page_count(Direction::Out).unwrap() >= 1);
    assert!(pcsr.page_count(Direction::In).unwrap() >= 1);

    let mut stopped_early = false;
    pcsr.for_each_node_block(QueryLimits::NONE, |_start, blk| {
        assert!(!blk.is_empty());
        stopped_early = true;
        Ok(false)
    })
    .unwrap();
    assert!(stopped_early);
    assert_eq!(pcsr.decode_nodes(QueryLimits::NONE).unwrap().len(), 41);

    let mut out_edges_seen = 0usize;
    pcsr.for_each_page(Direction::Out, QueryLimits::NONE, |_vr, _ind, idx| {
        out_edges_seen += idx.len();
        Ok(())
    })
    .unwrap();
    assert_eq!(out_edges_seen, 80);

    let mut clipped_verts = 0u32;
    pcsr.for_each_page_in(Direction::In, 5..17, QueryLimits::NONE, |vr, ind, _idx| {
        assert_eq!(ind.len(), (vr.end - vr.start) as usize + 1);
        clipped_verts += vr.end - vr.start;
        Ok(())
    })
    .unwrap();
    assert_eq!(clipped_verts, 12);

    // `edges::csr` & `edges::csr_u64` fast-path over `P_CSR` in both `IdSpace::Dense` and `IdSpace::Dictionary`
    let dense_csr = edges::csr(
        &ext_rete,
        &EdgeSpec::new(),
        CsrOpts {
            ids: IdSpace::Dense,
            direction: Direction::Out,
            simple: true,
        },
    )
    .unwrap();
    assert_eq!(dense_csr.indices.len(), 80);
    let dict_csr = edges::csr_u64(
        &ext_rete,
        &EdgeSpec::new(),
        CsrOpts {
            ids: IdSpace::Dictionary,
            direction: Direction::In,
            simple: false,
        },
    )
    .unwrap();
    assert_eq!(dict_csr.indices.len(), 80);

    // Forward-only CSR rejects `Direction::In` cleanly
    let mut ao_fwd = AssembleOptions::bindings();
    ao_fwd.with_pyramid = false;
    ao_fwd.csr = Some(CsrBuildOpts::forward_only());
    let (v5_fwd, _) = assemble_dataset_opts(
        parse_statements("<http://ex/a> <http://ex/p> <http://ex/b> .", "nt").unwrap(),
        &ao_fwd,
        |_, _| Vec::new(),
    );
    let r_fwd =
        Rete::open(&finish_in_ram_with(v5_fwd, None, WriteOpts::default()).unwrap()).unwrap();
    let pcsr_fwd = r_fwd.paged_csr().unwrap();
    assert!(!pcsr_fwd.has_reverse());
    assert!(pcsr_fwd
        .for_each_page(Direction::In, QueryLimits::NONE, |_, _, _| Ok(()))
        .is_err());

    // Blob SPARQL built-in functions (`blobSize`, `blobType`, `blobRef`) on stored blob vs inline base64
    let blob_q = r#"
        PREFIX fn: <https://w3id.org/rete/fn#>
        SELECT ?s (fn:blobSize(?m) AS ?sz) (fn:blobType(?m) AS ?ty) (fn:blobRef(?m) AS ?rf)
        WHERE { ?s <http://ex/media> ?m }
        ORDER BY ?s
    "#;
    if let QueryOutput::Select(_, rows) = eval_query(&ext_rete, blob_q).unwrap() {
        assert_eq!(rows.len(), 2);
        assert!(rows[0].get("ty").unwrap().contains("image/jpeg"));
        assert!(rows[0].get("rf").unwrap().contains("off="));
        assert!(rows[1].get("sz").unwrap().contains("\"4\""));
        assert!(!rows[1].contains_key("rf"));
    } else {
        panic!("expected Select");
    }

    let _ = std::fs::remove_dir_all(&tmp);
}

#[test]
fn sealed_blobs_dir_spill_resume_and_age_09_compat() {
    let tmp = std::env::temp_dir().join(format!(
        "rete-cov09-seal-age-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    let assets = tmp.join("assets");
    let spill_dir = tmp.join("spill");
    std::fs::create_dir_all(&assets).unwrap();
    std::fs::create_dir_all(&spill_dir).unwrap();

    let pdf_payload = b"%PDF-1.7\nSECRET-09-SEALED-ATTACHMENT-PAYLOAD-BYTES\n%%EOF\n";
    std::fs::write(assets.join("doc.pdf"), pdf_payload).unwrap();

    let k = SealKey::from_bytes([0x42; 32]);
    // step 1's single key: base64 values and ns#file attachments, slot 0
    let plan = SealPlan::single(k);

    // 1. Direct `BlobBuf` & `Refused` coverage (sealing + `--blobs-dir` + dedup + token_of + refused messages)
    assert!(BlobBuf::from_options(None, None).unwrap().is_none());
    assert!(!BlobBuf::new(32).seals());
    let mut bb = BlobBuf::from_options_with_seal(Some(16), Some(&assets), Some(plan.clone()))
        .unwrap()
        .unwrap();
    assert!(bb.seals());
    assert!(bb.is_empty());
    let file_lit = "\"doc.pdf\"^^<https://w3id.org/rete/ns#file>";
    let b64_lit = format!(
        "\"{}\"^^<http://www.w3.org/2001/XMLSchema#base64Binary>",
        b64_encode(b"inline-secret-payload-bytes")
    );
    let tok_f1 = bb.try_rewrite(file_lit).unwrap().unwrap();
    let tok_f2 = bb.rewrite(file_lit).unwrap();
    assert_eq!(tok_f1, tok_f2);
    assert_eq!(bb.token_of("", file_lit).as_deref(), Some(tok_f1.as_str()));
    let tok_b1 = bb.rewrite_stmt("<http://ex/s1>", "", &b64_lit).unwrap();
    assert_eq!(bb.token_of("", &b64_lit).as_deref(), Some(tok_b1.as_str()));
    assert!(!bb.is_empty());
    assert!(bb.len() >= 32);
    // Refusal paths: non-canonical base64 and base64 inside a quoted triple
    assert!(bb
        .rewrite_stmt(
            "<http://ex/bad1>",
            "",
            "\"not valid b64!\"^^<http://www.w3.org/2001/XMLSchema#base64Binary>"
        )
        .is_none());
    assert!(bb
        .rewrite_stmt(
            "<http://ex/bad2>",
            "",
            "<< <http://ex/a> <http://ex/b> \"AQID\"^^<http://www.w3.org/2001/XMLSchema#base64Binary> >>"
        )
        .is_none());
    let msg_partial = bb.refused.message(false).unwrap();
    let msg_complete = bb.refused.message(true).unwrap();
    assert!(msg_partial.contains("at least 2"));
    assert!(msg_complete.contains("not in canonical base64"));
    assert!(msg_complete.contains("inside a quoted triple"));

    // 2. Direct `BlobSpill::create_with_seal` + resume (`s rel len salt mime` index parsing & dedup)
    let mut sp1 = BlobSpill::create_with_seal(
        &spill_dir,
        Some(16),
        Some(&assets),
        false,
        Some(plan.clone()),
    )
    .unwrap();
    assert!(sp1.seals());
    assert!(sp1.is_empty());
    let sp_tok1 = sp1
        .rewrite_stmt("<http://ex/s1>", "", file_lit)
        .unwrap()
        .unwrap();
    let sp_tok2 = sp1.rewrite(&b64_lit).unwrap().unwrap();
    sp1.flush().unwrap();
    assert!(!sp1.is_empty());
    assert!(sp1.len() >= 32);
    drop(sp1);

    let mut sp2 = BlobSpill::create_with_seal(
        &spill_dir,
        Some(16),
        Some(&assets),
        true,
        Some(plan.clone()),
    )
    .unwrap();
    assert_eq!(sp2.rewrite(file_lit).unwrap().unwrap(), sp_tok1);
    assert_eq!(sp2.rewrite(&b64_lit).unwrap().unwrap(), sp_tok2);
    assert_eq!(sp2.dedup, 2);
    let (sp_path, sp_len) = sp2.finish().unwrap().unwrap();
    assert!(sp_path.exists() && sp_len > 0);

    // Empty spill removes `blobs.bin` cleanly
    let empty_spill_dir = tmp.join("empty_spill");
    std::fs::create_dir_all(&empty_spill_dir).unwrap();
    let sp_empty = BlobSpill::create_with(&empty_spill_dir, Some(64), None, false).unwrap();
    assert!(sp_empty.finish().unwrap().is_none());

    // 3. End-to-end `0x09` `--subject-layout shape` + `--typed-values` + `FSST` + `--blobs-dir` + `SealKey`
    //    across BOTH in-RAM and `build_external` (`F_FEATURES` coexisting with `VERSION_09` & `P_SHAPES`)!
    let trig = format!(
        r#"
        @prefix : <http://ex/> .
        @prefix xsd: <http://www.w3.org/2001/XMLSchema#> .
        @prefix rete: <https://w3id.org/rete/ns#> .
        :doc1 a :VaultDoc ; :rank "10"^^xsd:integer ; :label "confidential report alpha" ;
              :attachment "doc.pdf"^^rete:file ; :secret {b64_lit} .
        :doc2 a :VaultDoc ; :rank "20"^^xsd:integer ; :label "confidential report beta" ;
              :attachment "doc.pdf"^^rete:file .
        "#
    );
    let quads = parse_trig(&trig).unwrap();
    let wopts_09 = WriteOpts::default()
        .with_shapes(Some(ShapeOpts::default()))
        .with_typed_values(true);

    let ram_09 =
        test_overrides::with_local_opts(Some(DictCodec::Fsst), Some(4096), Some(true), || {
            let mut ao = AssembleOptions::sectioned();
            ao.with_pyramid = false;
            ao.perms = PermSet::CORE;
            ao.blobs_dir = Some(&assets);
            ao.seal = Some(&plan);
            let (v5, _) = assemble_dataset_checked(quads.clone(), &ao, |_, _| Vec::new()).unwrap();
            finish_in_ram_with(v5, None, wopts_09.clone()).unwrap()
        });

    let ext_out = tmp.join("sealed09.rete");
    let prev_shapes = shapes();
    set_shapes(Some(ShapeOpts::default()));
    let ext_res =
        test_overrides::with_local_opts(Some(DictCodec::Fsst), Some(4096), Some(true), || {
            let eopts = ExternalBuildOptions {
                tmp_dir: Some(tmp.join("ext_work")),
                memory_budget: 64 << 20,
                perms: PermSet::CORE,
                blobs_dir: Some(assets.clone()),
                seal: Some(plan.clone()),
                ..Default::default()
            };
            build_external(
                |emit| {
                    for q in &quads {
                        emit(q.clone())?;
                    }
                    Ok::<(), ExtBuildError>(())
                },
                &ext_out,
                eopts,
            )
        });
    set_shapes(prev_shapes);
    ext_res.unwrap();
    let ext_09 = std::fs::read(&ext_out).unwrap();

    for img in [&ram_09, &ext_09] {
        assert!(verify(img).unwrap());
        let hdr = rete_core::v06::Header06::from_bytes(img).unwrap();
        assert_eq!(hdr.version, rete_core::v06::VERSION_09);
        assert_ne!(hdr.flags & rete_core::v06::F_FEATURES, 0);
        assert_ne!(hdr.presence & rete_core::v06::P_SHAPES, 0);
        assert!(
            !img.windows(pdf_payload.len()).any(|w| w == pdf_payload),
            "plaintext PDF bytes must not appear in sealed 0x09 image"
        );

        let r = Rete::open(img).unwrap();
        // Unkeyed: returns `rete:sealed` references
        if let QueryOutput::Select(_, rows) = eval_query(
            &r,
            "SELECT ?a WHERE { <http://ex/doc1> <http://ex/attachment> ?a }",
        )
        .unwrap()
        {
            let sr = SealedRef::parse_token(&rows[0]["a"]).unwrap();
            assert_eq!(sr.mime, "application/pdf");
            assert!(r.dictionary().blobs().unwrap().open_sealed(&sr).is_none());
        } else {
            panic!("expected Select");
        }
        // Keyed: transparent base64 expansion + open_sealed verification
        r.set_seal_keys(std::slice::from_ref(&k)).unwrap();
        assert_eq!(r.verify_sealed().opened, 2);
        assert_eq!(
            select_count(
                &r,
                "SELECT ?s WHERE { ?s <http://ex/rank> ?rk FILTER(?rk >= 10) }"
            ),
            2
        );
    }

    // 4. `#640` Age encryption + `AgeReader` + `with_identities` over `0x09` shape image
    let sec_str = age::encode_secret(&[0x33; 32]).unwrap();
    let pub_str = age::recipient_of_secret(&sec_str).unwrap();
    let pub_pk = age::parse_recipient(&pub_str).unwrap();
    let mut rng_byte = 0x10u8;
    let mut fill = |buf: &mut [u8]| -> std::io::Result<()> {
        for b in buf.iter_mut() {
            rng_byte = rng_byte.wrapping_add(17);
            *b = rng_byte;
        }
        Ok(())
    };
    let mut ct = Vec::new();
    let pt_len = age::encrypt(
        Cursor::new(&ram_09),
        &mut ct,
        &Recipients::X25519(vec![pub_pk]),
        &mut fill,
    )
    .unwrap();
    assert_eq!(pt_len, ram_09.len() as u64);

    let mut ids = Identities::new();
    ids.add_identity_file(&format!("# vault key\n{sec_str}\n"))
        .unwrap();
    assert!(!format!("{ids:?}").contains(&sec_str));
    assert_eq!(AgeError::Armored.class(), "armor failure");
    assert_eq!(
        AgeError::Io(std::io::Error::other("x")).class(),
        "io failure"
    );

    let ar = AgeReader::open(SliceReader::new(&ct), &ids).unwrap();
    assert!(ar.is_local());
    assert!(!ar.counts_fetches());
    let scattered = ar.read_many_scattered(&[(0, 8), (64, 16)]).unwrap();
    assert_eq!(scattered[0], &ram_09[0..8]);
    assert_eq!(scattered[1], &ram_09[64..80]);

    let lazy_age = age::with_identities(Some(ids), || {
        Rete::open_ranged_lazy(BytesReader(Arc::from(ct.as_slice())))
    })
    .unwrap();
    lazy_age.set_seal_keys(&[k]).unwrap();
    assert_eq!(
        select_count(
            &lazy_age,
            "SELECT ?s ?a WHERE { ?s <http://ex/attachment> ?a }"
        ),
        2
    );

    // 5. `blob::sniff` MIME table & `resolve_blob_file` / `canonicalize_blobs_dir` safety rejections
    assert_eq!(b64_encoded_len(5), 8);
    for (magic, expected_mime) in [
        (&b"GIF89a..."[..], "image/gif"),
        (&b"RIFF\0\0\0\0WEBP"[..], "image/webp"),
        (&b"RIFF\0\0\0\0WAVE"[..], "audio/wav"),
        (&b"RIFF\0\0\0\0AVI "[..], "video/x-msvideo"),
        (&[0xFF, 0x0A][..], "image/jxl"),
        (&b"\0\0\0\x18ftypheic"[..], "image/heic"),
        (&b"\0\0\0\x18ftypqt  "[..], "video/quicktime"),
        (&b"\0\0\0\x18ftypM4A "[..], "audio/mp4"),
        (&b"\x1A\x45\xDF\xA3....webm"[..], "video/webm"),
        (&b"\x1A\x45\xDF\xA3....matroska"[..], "video/x-matroska"),
        (&b"fLaC..."[..], "audio/flac"),
        (&b"PK\x03\x04..."[..], "application/zip"),
        (&[0x28, 0xB5, 0x2F, 0xFD][..], "application/zstd"),
        (&b"PAR1..."[..], "application/vnd.apache.parquet"),
        (&b"PMTiles..."[..], "application/vnd.pmtiles"),
        (&b"SQLite format 3\0"[..], "application/vnd.sqlite3"),
        (&b"ply\n..."[..], "model/ply"),
    ] {
        assert_eq!(sniff(magic), expected_mime);
    }
    let canon_assets = canonicalize_blobs_dir(&assets).unwrap();
    assert!(canonicalize_blobs_dir(&assets.join("doc.pdf")).is_err());
    assert!(canonicalize_blobs_dir(&tmp.join("missing_dir")).is_err());
    std::fs::create_dir_all(assets.join("sub")).unwrap();
    for bad_rel in ["", "a\\u0000b", "/etc/passwd", "../outside", ".", "sub"] {
        assert!(
            resolve_blob_file(&canon_assets, bad_rel).is_err(),
            "must reject {bad_rel:?}"
        );
    }

    let _ = std::fs::remove_dir_all(&tmp);
}

#[test]
fn spatial_pushdown_across_join_leftjoin_union_and_ground_exprs() {
    let trig = r#"
        @prefix : <http://ex/> .
        @prefix geo: <http://www.opengis.net/ont/geosparql#> .
        @prefix xsd: <http://www.w3.org/2001/XMLSchema#> .

        :c1 a :Place ; :tag "alpha" ; :weight "10"^^xsd:int ;
            geo:asWKT "POINT(2.35 48.85)"^^geo:wktLiteral .
        :c2 a :Place ; :tag "beta" ; :weight "20"^^xsd:short ;
            geo:asWKT "POINT(2.36 48.86)"^^geo:wktLiteral ;
            :note "near" ;
            :altGeom "POINT(2.37 48.87)"^^geo:wktLiteral .
        :c3 a :Place ; :tag "far" ; :weight "30"^^xsd:long ;
            geo:asWKT "POINT(139.69 35.68)"^^geo:wktLiteral .
    "#;
    let mut ao = AssembleOptions::bindings();
    ao.with_pyramid = false;
    ao.spatial_index = true;
    let (v5, _) = assemble_dataset_opts(parse_trig(trig).unwrap(), &ao, |_, _| Vec::new());
    let bytes = finish_in_ram_with(v5, None, WriteOpts::default()).unwrap();
    let rete = Rete::open(&bytes).unwrap();

    // 1. `Plan::Join` with spatial BGP on LEFT and `Plan::Slice` sub-SELECT on RIGHT
    //    (cross-branch filter referencing both `?g` and `?tag` keeps `Plan::Filter` above `Plan::Join`)
    assert_eq!(
        select_count(
            &rete,
            r#"
            PREFIX geo: <http://www.opengis.net/ont/geosparql#>
            PREFIX geof: <http://www.opengis.net/def/function/geosparql/>
            SELECT ?s ?tag WHERE {
                ?s geo:asWKT ?g .
                { SELECT ?s ?tag WHERE { ?s <http://ex/tag> ?tag } LIMIT 10 }
                FILTER(geof:sfIntersects(?g, "POLYGON((2.0 48.0, 3.0 48.0, 3.0 49.0, 2.0 49.0, 2.0 48.0))"^^geo:wktLiteral) && STRLEN(?tag) >= 4)
            }
            "#
        ),
        2
    );

    // 2. `Plan::Join` with `Plan::Slice` sub-SELECT on LEFT and spatial BGP on RIGHT
    assert_eq!(
        select_count(
            &rete,
            r#"
            PREFIX geo: <http://www.opengis.net/ont/geosparql#>
            PREFIX geof: <http://www.opengis.net/def/function/geosparql/>
            SELECT ?s ?tag WHERE {
                { SELECT ?s ?tag WHERE { ?s <http://ex/tag> ?tag } LIMIT 10 }
                ?s geo:asWKT ?g .
                FILTER(geof:sfIntersects(?g, "POLYGON((2.0 48.0, 3.0 48.0, 3.0 49.0, 2.0 49.0, 2.0 48.0))"^^geo:wktLiteral) && ?tag = "alpha")
            }
            "#
        ),
        1
    );

    // 3. `Plan::Join` where spatial BGP is on RIGHT and probe-able BGP is on LEFT
    //    (using `VALUES` on right or sub-SELECT on right so `Join(Bgp_non_spatial, Slice_or_Bgp_spatial)` runs)
    assert_eq!(
        select_count(
            &rete,
            r#"
            PREFIX geo: <http://www.opengis.net/ont/geosparql#>
            PREFIX geof: <http://www.opengis.net/def/function/geosparql/>
            SELECT ?s ?tag WHERE {
                ?s <http://ex/tag> ?tag .
                { ?s geo:asWKT ?g }
                FILTER(geof:sfWithin(?g, IF(true, "POLYGON((2.0 48.0, 3.0 48.0, 3.0 49.0, 2.0 49.0, 2.0 48.0))"^^geo:wktLiteral, "POINT(0 0)"^^geo:wktLiteral)) && ?tag != "zzz")
            }
            "#
        ),
        2
    );

    // 4. `Plan::LeftJoin` (`OPTIONAL` binding `?note` referenced alongside `?g` in outer `FILTER`)
    assert_eq!(
        select_count(
            &rete,
            r#"
            PREFIX geo: <http://www.opengis.net/ont/geosparql#>
            PREFIX geof: <http://www.opengis.net/def/function/geosparql/>
            SELECT ?s ?note WHERE {
                ?s geo:asWKT ?g .
                OPTIONAL { ?s <http://ex/note> ?note }
                FILTER(geof:sfIntersects(?g, "POLYGON((2.0 48.0, 3.0 48.0, 3.0 49.0, 2.0 49.0, 2.0 48.0))"^^geo:wktLiteral) && (!BOUND(?note) || ?note = "near"))
            }
            "#
        ),
        2
    );

    // 5. `Plan::Union` with outer `FILTER` + ground expressions (`COALESCE`, arithmetic, `uom:degree`, integer sub-types)
    assert_eq!(
        select_count(
            &rete,
            r#"
            PREFIX geo: <http://www.opengis.net/ont/geosparql#>
            PREFIX geof: <http://www.opengis.net/def/function/geosparql/>
            PREFIX uom: <http://www.opengis.net/def/uom/OGC/1.0/>
            PREFIX xsd: <http://www.w3.org/2001/XMLSchema#>
            SELECT ?s WHERE {
                { ?s geo:asWKT ?g ; <http://ex/weight> ?w }
                UNION
                { ?s <http://ex/altGeom> ?g ; <http://ex/tag> ?w }
                FILTER(geof:distance(?g, COALESCE("POINT(2.35 48.85)"^^geo:wktLiteral, "POINT(0 0)"^^geo:wktLiteral), uom:degree) <= ("1"^^xsd:unsignedByte) && BOUND(?w))
            }
            "#
        ),
        3
    );
}

#[test]
fn union_default_graph_sharded_and_ordered_scans() {
    let mut mixed_trig = String::from("@prefix : <http://ex/> .\n");
    let mut named_only_trig = String::from("@prefix : <http://ex/> .\n");
    for i in 0..320 {
        mixed_trig.push_str(&format!(":s{i:04} :p \"d{i:04}\" .\n"));
        let g = (i % 4) + 1;
        mixed_trig.push_str(&format!(
            ":g{g} {{ :s{i:04} :p \"n{i:04}\" ; :q <http://ex/value_padding_{i:04}> . }}\n"
        ));
        named_only_trig.push_str(&format!(
            ":g{g} {{ :s{i:04} :p \"n{i:04}\" ; :q <http://ex/value_padding_{i:04}> . }}\n"
        ));
    }

    let prev_wopts = write_options();
    set_write_options(WriteOptions {
        tile_budget: 4096,
        ..prev_wopts
    });
    for (trig, expected_total) in [(&mixed_trig, 960usize), (&named_only_trig, 640usize)] {
        let mut ao = AssembleOptions::sectioned();
        ao.with_pyramid = false;
        let (v5, _) = assemble_dataset_opts(parse_trig(trig).unwrap(), &ao, |_, _| Vec::new());
        let bytes = finish_in_ram_with(v5, None, WriteOpts::default()).unwrap();
        let rete = Rete::open(&bytes).unwrap();

        let prev_threads = rete_core::query::query_threads();
        set_query_threads(4);
        let uopts = QueryOpts {
            union_default_graph: true,
            ..QueryOpts::default()
        };

        // Unordered full union scan across 4 worker shards
        if let QueryOutput::Select(_, rows) =
            eval_query_with(&rete, "SELECT (COUNT(*) AS ?c) WHERE { ?s ?p ?o }", uopts).unwrap()
        {
            assert!(rows[0]["c"].contains(&format!("\"{expected_total}\"")));
        } else {
            panic!("expected Select");
        }

        // Ordered merge scan across 4 worker shards (`ORDER BY ?s`)
        if let QueryOutput::Select(_, rows) = eval_query_with(
            &rete,
            "SELECT ?s ?o WHERE { ?s <http://ex/q> ?o } ORDER BY ?s",
            uopts,
        )
        .unwrap()
        {
            assert_eq!(rows.len(), 320);
        } else {
            panic!("expected Select");
        }

        set_query_threads(prev_threads);
    }
    set_write_options(prev_wopts);
}
