let wasm_bindgen = (function(exports) {
    let script_src;
    if (typeof document !== 'undefined' && document.currentScript !== null) {
        script_src = new URL(document.currentScript.src, location.href).toString();
    }

    /**
     * A CSR. `indptr` is a `Uint32Array` (a wasm32 module cannot hold more than
     * 2^32 edges); the call fails if the graph has more.
     */
    class CsrArrays {
        static __wrap(ptr) {
            const obj = Object.create(CsrArrays.prototype);
            obj.__wbg_ptr = ptr;
            CsrArraysFinalization.register(obj, obj.__wbg_ptr, obj);
            return obj;
        }
        __destroy_into_raw() {
            const ptr = this.__wbg_ptr;
            this.__wbg_ptr = 0;
            CsrArraysFinalization.unregister(this);
            return ptr;
        }
        free() {
            const ptr = this.__destroy_into_raw();
            wasm.__wbg_csrarrays_free(ptr, 0);
        }
        /**
         * The other end of each edge, grouped by row.
         * @returns {Uint32Array}
         */
        indices() {
            const ret = wasm.csrarrays_indices(this.__wbg_ptr);
            var v1 = getArrayU32FromWasm0(ret[0], ret[1]).slice();
            wasm.__wbindgen_free(ret[0], ret[1] * 4, 4);
            return v1;
        }
        /**
         * `node_count + 1` row offsets.
         * @returns {Uint32Array}
         */
        indptr() {
            const ret = wasm.csrarrays_indptr(this.__wbg_ptr);
            if (ret[3]) {
                throw takeObject(ret[2]);
            }
            var v1 = getArrayU32FromWasm0(ret[0], ret[1]).slice();
            wasm.__wbindgen_free(ret[0], ret[1] * 4, 4);
            return v1;
        }
        /**
         * JSON `{"direction":"out"|"in","missingPredicates":[…]}`.
         * @returns {string}
         */
        meta() {
            let deferred1_0;
            let deferred1_1;
            try {
                const ret = wasm.csrarrays_meta(this.__wbg_ptr);
                deferred1_0 = ret[0];
                deferred1_1 = ret[1];
                return getStringFromWasm0(ret[0], ret[1]);
            } finally {
                wasm.__wbindgen_free(deferred1_0, deferred1_1, 1);
            }
        }
        /**
         * How many nodes (rows).
         * @returns {number}
         */
        node_count() {
            const ret = wasm.csrarrays_node_count(this.__wbg_ptr);
            return ret >>> 0;
        }
        /**
         * Dense numbering: the file's node id of each dense id.
         * @returns {Uint32Array | undefined}
         */
        nodes() {
            const ret = wasm.csrarrays_nodes(this.__wbg_ptr);
            let v1;
            if (ret[0] !== 0) {
                v1 = getArrayU32FromWasm0(ret[0], ret[1]).slice();
                wasm.__wbindgen_free(ret[0], ret[1] * 4, 4);
            }
            return v1;
        }
        /**
         * Did the index give the rows in order, with no scatter?
         * @returns {boolean}
         */
        rows_in_index_order() {
            const ret = wasm.csrarrays_rows_in_index_order(this.__wbg_ptr);
            return ret !== 0;
        }
        /**
         * The same graph with the rows the other way round, from memory.
         * @returns {CsrArrays}
         */
        transpose() {
            const ret = wasm.csrarrays_transpose(this.__wbg_ptr);
            return CsrArrays.__wrap(ret);
        }
    }
    if (Symbol.dispose) CsrArrays.prototype[Symbol.dispose] = CsrArrays.prototype.free;
    exports.CsrArrays = CsrArrays;

    /**
     * Edge columns. Each getter returns a new `Uint32Array`.
     */
    class EdgeArrays {
        static __wrap(ptr) {
            const obj = Object.create(EdgeArrays.prototype);
            obj.__wbg_ptr = ptr;
            EdgeArraysFinalization.register(obj, obj.__wbg_ptr, obj);
            return obj;
        }
        __destroy_into_raw() {
            const ptr = this.__wbg_ptr;
            this.__wbg_ptr = 0;
            EdgeArraysFinalization.unregister(this);
            return ptr;
        }
        free() {
            const ptr = this.__destroy_into_raw();
            wasm.__wbg_edgearrays_free(ptr, 0);
        }
        /**
         * Target node of each edge.
         * @returns {Uint32Array}
         */
        dst() {
            const ret = wasm.edgearrays_dst(this.__wbg_ptr);
            var v1 = getArrayU32FromWasm0(ret[0], ret[1]).slice();
            wasm.__wbindgen_free(ret[0], ret[1] * 4, 4);
            return v1;
        }
        /**
         * Are there no edges?
         * @returns {boolean}
         */
        is_empty() {
            const ret = wasm.edgearrays_is_empty(this.__wbg_ptr);
            return ret !== 0;
        }
        /**
         * How many edges.
         * @returns {number}
         */
        len() {
            const ret = wasm.edgearrays_len(this.__wbg_ptr);
            return ret >>> 0;
        }
        /**
         * JSON `{"missingPredicates":[…],"sortedBySource":bool}`.
         * @returns {string}
         */
        meta() {
            let deferred1_0;
            let deferred1_1;
            try {
                const ret = wasm.edgearrays_meta(this.__wbg_ptr);
                deferred1_0 = ret[0];
                deferred1_1 = ret[1];
                return getStringFromWasm0(ret[0], ret[1]);
            } finally {
                wasm.__wbindgen_free(deferred1_0, deferred1_1, 1);
            }
        }
        /**
         * How many nodes the ids range over.
         * @returns {number}
         */
        node_count() {
            const ret = wasm.edgearrays_node_count(this.__wbg_ptr);
            return ret >>> 0;
        }
        /**
         * Dense numbering: the file's node id of each dense id (`undefined` for
         * `ids: "dictionary"`).
         * @returns {Uint32Array | undefined}
         */
        nodes() {
            const ret = wasm.edgearrays_nodes(this.__wbg_ptr);
            let v1;
            if (ret[0] !== 0) {
                v1 = getArrayU32FromWasm0(ret[0], ret[1]).slice();
                wasm.__wbindgen_free(ret[0], ret[1] * 4, 4);
            }
            return v1;
        }
        /**
         * Predicate id of each edge (`undefined` unless `withPredicate`).
         * @returns {Uint32Array | undefined}
         */
        pred() {
            const ret = wasm.edgearrays_pred(this.__wbg_ptr);
            let v1;
            if (ret[0] !== 0) {
                v1 = getArrayU32FromWasm0(ret[0], ret[1]).slice();
                wasm.__wbindgen_free(ret[0], ret[1] * 4, 4);
            }
            return v1;
        }
        /**
         * Source node of each edge.
         * @returns {Uint32Array}
         */
        src() {
            const ret = wasm.edgearrays_src(this.__wbg_ptr);
            var v1 = getArrayU32FromWasm0(ret[0], ret[1]).slice();
            wasm.__wbindgen_free(ret[0], ret[1] * 4, 4);
            return v1;
        }
    }
    if (Symbol.dispose) EdgeArrays.prototype[Symbol.dispose] = EdgeArrays.prototype.free;
    exports.EdgeArrays = EdgeArrays;

    /**
     * A chunked read of the edges.
     */
    class EdgeStream {
        static __wrap(ptr) {
            const obj = Object.create(EdgeStream.prototype);
            obj.__wbg_ptr = ptr;
            EdgeStreamFinalization.register(obj, obj.__wbg_ptr, obj);
            return obj;
        }
        __destroy_into_raw() {
            const ptr = this.__wbg_ptr;
            this.__wbg_ptr = 0;
            EdgeStreamFinalization.unregister(this);
            return ptr;
        }
        free() {
            const ptr = this.__destroy_into_raw();
            wasm.__wbg_edgestream_free(ptr, 0);
        }
        /**
         * JSON `{"missingPredicates":[…]}`.
         * @returns {string}
         */
        meta() {
            let deferred1_0;
            let deferred1_1;
            try {
                const ret = wasm.edgestream_meta(this.__wbg_ptr);
                deferred1_0 = ret[0];
                deferred1_1 = ret[1];
                return getStringFromWasm0(ret[0], ret[1]);
            } finally {
                wasm.__wbindgen_free(deferred1_0, deferred1_1, 1);
            }
        }
        /**
         * The next chunk of at least `max_edges` edges, `undefined` at the end.
         * @param {number} max_edges
         * @returns {EdgeArrays | undefined}
         */
        next_chunk(max_edges) {
            const ret = wasm.edgestream_next_chunk(this.__wbg_ptr, max_edges);
            if (ret[2]) {
                throw takeObject(ret[1]);
            }
            return ret[0] === 0 ? undefined : EdgeArrays.__wrap(ret[0]);
        }
        /**
         * How many nodes the ids range over.
         * @returns {number}
         */
        node_count() {
            const ret = wasm.edgestream_node_count(this.__wbg_ptr);
            return ret >>> 0;
        }
        /**
         * Dense numbering: the file's node id of each dense id.
         * @returns {Uint32Array | undefined}
         */
        nodes() {
            const ret = wasm.edgestream_nodes(this.__wbg_ptr);
            let v1;
            if (ret[0] !== 0) {
                v1 = getArrayU32FromWasm0(ret[0], ret[1]).slice();
                wasm.__wbindgen_free(ret[0], ret[1] * 4, 4);
            }
            return v1;
        }
    }
    if (Symbol.dispose) EdgeStream.prototype[Symbol.dispose] = EdgeStream.prototype.free;
    exports.EdgeStream = EdgeStream;

    /**
     * A set of open graphs to run one query over. Add each handle (the set keeps
     * its own reference, so the handle stays usable), then call
     * [`FederationSet::run`].
     */
    class FederationSet {
        __destroy_into_raw() {
            const ptr = this.__wbg_ptr;
            this.__wbg_ptr = 0;
            FederationSetFinalization.unregister(this);
            return ptr;
        }
        free() {
            const ptr = this.__destroy_into_raw();
            wasm.__wbg_federationset_free(ptr, 0);
        }
        /**
         * Add a graph held in memory; `name` labels it in the report and in errors.
         * @param {Graph} graph
         * @param {string} name
         */
        add_graph(graph, name) {
            _assertClass(graph, Graph);
            const ptr0 = passStringToWasm0(name, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            const len0 = WASM_VECTOR_LEN;
            wasm.federationset_add_graph(this.__wbg_ptr, graph.__wbg_ptr, ptr0, len0);
        }
        /**
         * Add a lazily range-read graph (worker or Node only, like the handle).
         * @param {RemoteGraph} graph
         * @param {string} name
         */
        add_remote(graph, name) {
            _assertClass(graph, RemoteGraph);
            const ptr0 = passStringToWasm0(name, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            const len0 = WASM_VECTOR_LEN;
            wasm.federationset_add_remote(this.__wbg_ptr, graph.__wbg_ptr, ptr0, len0);
        }
        /**
         * @returns {boolean}
         */
        is_empty() {
            const ret = wasm.federationset_is_empty(this.__wbg_ptr);
            return ret !== 0;
        }
        /**
         * How many sources are in the set.
         * @returns {number}
         */
        len() {
            const ret = wasm.federationset_len(this.__wbg_ptr);
            return ret >>> 0;
        }
        constructor() {
            const ret = wasm.federationset_new();
            this.__wbg_ptr = ret;
            FederationSetFinalization.register(this, this.__wbg_ptr, this);
            return this;
        }
        /**
         * Run `query` over every source and merge (see `rete_core::federate`). The
         * answer is the usual JSON envelope plus a `federation` member
         * (`{"sources":[{name,pruned,contributed,routingError}]}`) and, when a
         * FILTER absorbed type errors in any source, `warnings`. `limits` is the
         * optional JSON of `Graph::query_opts`, bounding the federation as a whole;
         * a spent budget throws a `BudgetExceededError` with nothing in part.
         * `quoted_triple_syntax` is `""` (RDF 1.2), `"rdf12"` or `"rdf-star"`.
         * @param {string} query
         * @param {boolean} route
         * @param {boolean} disjoint
         * @param {boolean} union_default
         * @param {string} quoted_triple_syntax
         * @param {string | null} [limits]
         * @returns {string}
         */
        run(query, route, disjoint, union_default, quoted_triple_syntax, limits) {
            let deferred5_0;
            let deferred5_1;
            try {
                const ptr0 = passStringToWasm0(query, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
                const len0 = WASM_VECTOR_LEN;
                const ptr1 = passStringToWasm0(quoted_triple_syntax, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
                const len1 = WASM_VECTOR_LEN;
                var ptr2 = isLikeNone(limits) ? 0 : passStringToWasm0(limits, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
                var len2 = WASM_VECTOR_LEN;
                const ret = wasm.federationset_run(this.__wbg_ptr, ptr0, len0, route, disjoint, union_default, ptr1, len1, ptr2, len2);
                var ptr4 = ret[0];
                var len4 = ret[1];
                if (ret[3]) {
                    ptr4 = 0; len4 = 0;
                    throw takeObject(ret[2]);
                }
                deferred5_0 = ptr4;
                deferred5_1 = len4;
                return getStringFromWasm0(ptr4, len4);
            } finally {
                wasm.__wbindgen_free(deferred5_0, deferred5_1, 1);
            }
        }
    }
    if (Symbol.dispose) FederationSet.prototype[Symbol.dispose] = FederationSet.prototype.free;
    exports.FederationSet = FederationSet;

    /**
     * A `.rete` opened **once** and kept resident, so a client (the playground's
     * cached/in-memory mode) can run many queries on a big file without re-copying
     * the whole buffer into wasm and re-decoding its dictionary on every call. The
     * methods mirror the free functions above but operate on the already-open
     * [`Rete`]. The few index-free readers (`schema_packed`, `progressive_query`,
     * `check_schema`) stay free functions — they read small ranges from the buffer
     * and are called rarely (once at load / on demand), so a handle buys little.
     */
    class Graph {
        __destroy_into_raw() {
            const ptr = this.__wbg_ptr;
            this.__wbg_ptr = 0;
            GraphFinalization.unregister(this);
            return ptr;
        }
        free() {
            const ptr = this.__destroy_into_raw();
            wasm.__wbg_graph_free(ptr, 0);
        }
        /**
         * See [`card`] — the Dataset Card of the resident file.
         * @returns {string | undefined}
         */
        card() {
            const ret = wasm.graph_card(this.__wbg_ptr);
            let v1;
            if (ret[0] !== 0) {
                v1 = getStringFromWasm0(ret[0], ret[1]).slice();
                wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
            }
            return v1;
        }
        /**
         * See [`card_and_build`] — the card and the build record of the resident
         * file, in the same envelope the remote path returns, so one caller
         * handles both sources.
         * @returns {string}
         */
        card_and_build() {
            let deferred1_0;
            let deferred1_1;
            try {
                const ret = wasm.graph_card_and_build(this.__wbg_ptr);
                deferred1_0 = ret[0];
                deferred1_1 = ret[1];
                return getStringFromWasm0(ret[0], ret[1]);
            } finally {
                wasm.__wbindgen_free(deferred1_0, deferred1_1, 1);
            }
        }
        /**
         * Base content hash, unchanged by local edits.
         * @returns {string}
         */
        content_hash() {
            let deferred1_0;
            let deferred1_1;
            try {
                const ret = wasm.graph_content_hash(this.__wbg_ptr);
                deferred1_0 = ret[0];
                deferred1_1 = ret[1];
                return getStringFromWasm0(ret[0], ret[1]);
            } finally {
                wasm.__wbindgen_free(deferred1_0, deferred1_1, 1);
            }
        }
        /**
         * The graph as a CSR (`direction`: `"out"` or `"in"`, `simple`).
         * @param {string} options
         * @returns {CsrArrays}
         */
        csr(options) {
            const ptr0 = passStringToWasm0(options, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            const len0 = WASM_VECTOR_LEN;
            const ret = wasm.graph_csr(this.__wbg_ptr, ptr0, len0);
            if (ret[2]) {
                throw takeObject(ret[1]);
            }
            return CsrArrays.__wrap(ret[0]);
        }
        /**
         * The same edges in chunks (`EdgeStream.next_chunk(maxEdges)`), for a graph
         * that should not be held whole. Dense numbering reads the index twice.
         * @param {string} options
         * @returns {EdgeStream}
         */
        edge_chunks(options) {
            const ptr0 = passStringToWasm0(options, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            const len0 = WASM_VECTOR_LEN;
            const ret = wasm.graph_edge_chunks(this.__wbg_ptr, ptr0, len0);
            if (ret[2]) {
                throw takeObject(ret[1]);
            }
            return EdgeStream.__wrap(ret[0]);
        }
        /**
         * The edges as integer columns, no term decoded: every triple of the
         * graph whose object is a node (not a literal). `options` is a JSON object
         * (`predicates`, `graph`, `union`, `withPredicate`, `ids`: `"dense"` or
         * `"dictionary"`). See `rete_core::edges` and docs/graph-algorithms.md.
         * @param {string} options
         * @returns {EdgeArrays}
         */
        edges(options) {
            const ptr0 = passStringToWasm0(options, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            const len0 = WASM_VECTOR_LEN;
            const ret = wasm.graph_edges(this.__wbg_ptr, ptr0, len0);
            if (ret[2]) {
                throw takeObject(ret[1]);
            }
            return EdgeArrays.__wrap(ret[0]);
        }
        /**
         * See [`file_layout`].
         * @returns {string}
         */
        file_layout() {
            let deferred2_0;
            let deferred2_1;
            try {
                const ret = wasm.graph_file_layout(this.__wbg_ptr);
                var ptr1 = ret[0];
                var len1 = ret[1];
                if (ret[3]) {
                    ptr1 = 0; len1 = 0;
                    throw takeObject(ret[2]);
                }
                deferred2_0 = ptr1;
                deferred2_1 = len1;
                return getStringFromWasm0(ptr1, len1);
            } finally {
                wasm.__wbindgen_free(deferred2_0, deferred2_1, 1);
            }
        }
        /**
         * Translate a GQL read query (`MATCH … RETURN …`) to SPARQL, resolving
         * its bare names against this file (`rete_core::gql_to_sparql`). Run the
         * result with any of the `query*` methods.
         * @param {string} query
         * @returns {string}
         */
        gql_to_sparql(query) {
            let deferred3_0;
            let deferred3_1;
            try {
                const ptr0 = passStringToWasm0(query, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
                const len0 = WASM_VECTOR_LEN;
                const ret = wasm.graph_gql_to_sparql(this.__wbg_ptr, ptr0, len0);
                var ptr2 = ret[0];
                var len2 = ret[1];
                if (ret[3]) {
                    ptr2 = 0; len2 = 0;
                    throw takeObject(ret[2]);
                }
                deferred3_0 = ptr2;
                deferred3_1 = len2;
                return getStringFromWasm0(ptr2, len2);
            } finally {
                wasm.__wbindgen_free(deferred3_0, deferred3_1, 1);
            }
        }
        /**
         * See [`graph_names`].
         * @returns {string}
         */
        graph_names() {
            let deferred2_0;
            let deferred2_1;
            try {
                const ret = wasm.graph_graph_names(this.__wbg_ptr);
                var ptr1 = ret[0];
                var len1 = ret[1];
                if (ret[3]) {
                    ptr1 = 0; len1 = 0;
                    throw takeObject(ret[2]);
                }
                deferred2_0 = ptr1;
                deferred2_1 = len1;
                return getStringFromWasm0(ptr1, len1);
            } finally {
                wasm.__wbindgen_free(deferred2_0, deferred2_1, 1);
            }
        }
        /**
         * See [`info`].
         * @returns {string}
         */
        info() {
            let deferred1_0;
            let deferred1_1;
            try {
                const ret = wasm.graph_info(this.__wbg_ptr);
                deferred1_0 = ret[0];
                deferred1_1 = ret[1];
                return getStringFromWasm0(ret[0], ret[1]);
            } finally {
                wasm.__wbindgen_free(deferred1_0, deferred1_1, 1);
            }
        }
        /**
         * Open a `.rete` image and keep it resident for repeated querying.
         *
         * `keys`, optional, are the seal keys of this graph (64 hex characters
         * each): its sealed values then read back as the original
         * `xsd:base64Binary` literals. They belong to this handle alone. A key that
         * fits no slot of the file is refused by its id; a sealed item that does not
         * open makes the query that reads it throw, naming the item.
         *
         * `identity` (`AGE-SECRET-KEY-1...` strings) and `passphrase` open an
         * **age-encrypted** image (`.rete.age`): it is decrypted into memory, and
         * the identities are used for this open alone. Without them the open throws,
         * naming the reason.
         * @param {Uint8Array} bytes
         * @param {string[] | null} [keys]
         * @param {string[] | null} [identity]
         * @param {string | null} [passphrase]
         */
        constructor(bytes, keys, identity, passphrase) {
            const ptr0 = passArray8ToWasm0(bytes, wasm.__wbindgen_malloc);
            const len0 = WASM_VECTOR_LEN;
            var ptr1 = isLikeNone(keys) ? 0 : passArrayJsValueToWasm0(keys, wasm.__wbindgen_malloc);
            var len1 = WASM_VECTOR_LEN;
            var ptr2 = isLikeNone(identity) ? 0 : passArrayJsValueToWasm0(identity, wasm.__wbindgen_malloc);
            var len2 = WASM_VECTOR_LEN;
            var ptr3 = isLikeNone(passphrase) ? 0 : passStringToWasm0(passphrase, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            var len3 = WASM_VECTOR_LEN;
            const ret = wasm.graph_new(ptr0, len0, ptr1, len1, ptr2, len2, ptr3, len3);
            if (ret[2]) {
                throw takeObject(ret[1]);
            }
            this.__wbg_ptr = ret[0];
            GraphFinalization.register(this, this.__wbg_ptr, this);
            return this;
        }
        /**
         * How many nodes the file numbers: its own node ids are `0..node_count`.
         * @returns {number}
         */
        node_count() {
            const ret = wasm.graph_node_count(this.__wbg_ptr);
            return ret >>> 0;
        }
        /**
         * The terms of these file node ids, a JSON array (`null` for an unknown id).
         * @param {Uint32Array} ids
         * @param {string | null} [limits]
         * @returns {string}
         */
        node_terms(ids, limits) {
            let deferred4_0;
            let deferred4_1;
            try {
                const ptr0 = passArray32ToWasm0(ids, wasm.__wbindgen_malloc);
                const len0 = WASM_VECTOR_LEN;
                var ptr1 = isLikeNone(limits) ? 0 : passStringToWasm0(limits, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
                var len1 = WASM_VECTOR_LEN;
                const ret = wasm.graph_node_terms(this.__wbg_ptr, ptr0, len0, ptr1, len1);
                var ptr3 = ret[0];
                var len3 = ret[1];
                if (ret[3]) {
                    ptr3 = 0; len3 = 0;
                    throw takeObject(ret[2]);
                }
                deferred4_0 = ptr3;
                deferred4_1 = len3;
                return getStringFromWasm0(ptr3, len3);
            } finally {
                wasm.__wbindgen_free(deferred4_0, deferred4_1, 1);
            }
        }
        /**
         * Plan running `query` as chunks split by the values of `var` — see
         * `rete_core::partition_plan`. JSON `{var, form, keys_query,
         * keys_from_where, offset, limit, dedupe}`, or an error saying why the
         * split would change the answer.
         * @param {string} query
         * @param {string} _var
         * @returns {string}
         */
        partition_plan(query, _var) {
            let deferred4_0;
            let deferred4_1;
            try {
                const ptr0 = passStringToWasm0(query, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
                const len0 = WASM_VECTOR_LEN;
                const ptr1 = passStringToWasm0(_var, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
                const len1 = WASM_VECTOR_LEN;
                const ret = wasm.graph_partition_plan(this.__wbg_ptr, ptr0, len0, ptr1, len1);
                var ptr3 = ret[0];
                var len3 = ret[1];
                if (ret[3]) {
                    ptr3 = 0; len3 = 0;
                    throw takeObject(ret[2]);
                }
                deferred4_0 = ptr3;
                deferred4_1 = len3;
                return getStringFromWasm0(ptr3, len3);
            } finally {
                wasm.__wbindgen_free(deferred4_0, deferred4_1, 1);
            }
        }
        /**
         * Compute [inserted, deleted, patch] as JSON. A null membership in
         * the patch removes a stored edit. Reapply committed rows with
         * set_delta before querying: planning clears the query overlay.
         * @param {string} rows
         * @param {string} text
         * @returns {string}
         */
        plan_update(rows, text) {
            let deferred4_0;
            let deferred4_1;
            try {
                const ptr0 = passStringToWasm0(rows, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
                const len0 = WASM_VECTOR_LEN;
                const ptr1 = passStringToWasm0(text, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
                const len1 = WASM_VECTOR_LEN;
                const ret = wasm.graph_plan_update(this.__wbg_ptr, ptr0, len0, ptr1, len1);
                var ptr3 = ret[0];
                var len3 = ret[1];
                if (ret[3]) {
                    ptr3 = 0; len3 = 0;
                    throw takeObject(ret[2]);
                }
                deferred4_0 = ptr3;
                deferred4_1 = len3;
                return getStringFromWasm0(ptr3, len3);
            } finally {
                wasm.__wbindgen_free(deferred4_0, deferred4_1, 1);
            }
        }
        /**
         * The terms of these predicate ids (1-based), a JSON array.
         * @param {Uint32Array} ids
         * @returns {string}
         */
        predicate_terms(ids) {
            let deferred2_0;
            let deferred2_1;
            try {
                const ptr0 = passArray32ToWasm0(ids, wasm.__wbindgen_malloc);
                const len0 = WASM_VECTOR_LEN;
                const ret = wasm.graph_predicate_terms(this.__wbg_ptr, ptr0, len0);
                deferred2_0 = ret[0];
                deferred2_1 = ret[1];
                return getStringFromWasm0(ret[0], ret[1]);
            } finally {
                wasm.__wbindgen_free(deferred2_0, deferred2_1, 1);
            }
        }
        /**
         * See [`prefix_search`].
         * @param {string} prefix
         * @param {number} limit
         * @returns {string}
         */
        prefix_search(prefix, limit) {
            let deferred3_0;
            let deferred3_1;
            try {
                const ptr0 = passStringToWasm0(prefix, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
                const len0 = WASM_VECTOR_LEN;
                const ret = wasm.graph_prefix_search(this.__wbg_ptr, ptr0, len0, limit);
                var ptr2 = ret[0];
                var len2 = ret[1];
                if (ret[3]) {
                    ptr2 = 0; len2 = 0;
                    throw takeObject(ret[2]);
                }
                deferred3_0 = ptr2;
                deferred3_1 = len2;
                return getStringFromWasm0(ptr2, len2);
            } finally {
                wasm.__wbindgen_free(deferred3_0, deferred3_1, 1);
            }
        }
        /**
         * See [`pyramid_tree`].
         * @returns {string}
         */
        pyramid_tree() {
            let deferred2_0;
            let deferred2_1;
            try {
                const ret = wasm.graph_pyramid_tree(this.__wbg_ptr);
                var ptr1 = ret[0];
                var len1 = ret[1];
                if (ret[3]) {
                    ptr1 = 0; len1 = 0;
                    throw takeObject(ret[2]);
                }
                deferred2_0 = ptr1;
                deferred2_1 = len1;
                return getStringFromWasm0(ptr1, len1);
            } finally {
                wasm.__wbindgen_free(deferred2_0, deferred2_1, 1);
            }
        }
        /**
         * A **lazy, resumable cursor** over the quads of this graph — the streaming
         * export path. See [`QuadCursor`]; `graph` selects one graph (`""` = the
         * default graph), `None` streams the default graph followed by every named
         * graph. `s` / `p` / `o` optionally restrict the dump to a triple pattern,
         * which **prunes tiles** rather than filtering rows.
         * @param {string | null} [graph]
         * @param {string | null} [s]
         * @param {string | null} [p]
         * @param {string | null} [o]
         * @returns {QuadCursor}
         */
        quads(graph, s, p, o) {
            var ptr0 = isLikeNone(graph) ? 0 : passStringToWasm0(graph, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            var len0 = WASM_VECTOR_LEN;
            var ptr1 = isLikeNone(s) ? 0 : passStringToWasm0(s, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            var len1 = WASM_VECTOR_LEN;
            var ptr2 = isLikeNone(p) ? 0 : passStringToWasm0(p, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            var len2 = WASM_VECTOR_LEN;
            var ptr3 = isLikeNone(o) ? 0 : passStringToWasm0(o, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            var len3 = WASM_VECTOR_LEN;
            const ret = wasm.graph_quads(this.__wbg_ptr, ptr0, len0, ptr1, len1, ptr2, len2, ptr3, len3);
            return QuadCursor.__wrap(ret);
        }
        /**
         * See [`query`].
         * @param {string} query
         * @param {string} format
         * @returns {string}
         */
        query(query, format) {
            let deferred4_0;
            let deferred4_1;
            try {
                const ptr0 = passStringToWasm0(query, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
                const len0 = WASM_VECTOR_LEN;
                const ptr1 = passStringToWasm0(format, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
                const len1 = WASM_VECTOR_LEN;
                const ret = wasm.graph_query(this.__wbg_ptr, ptr0, len0, ptr1, len1);
                var ptr3 = ret[0];
                var len3 = ret[1];
                if (ret[3]) {
                    ptr3 = 0; len3 = 0;
                    throw takeObject(ret[2]);
                }
                deferred4_0 = ptr3;
                deferred4_1 = len3;
                return getStringFromWasm0(ptr3, len3);
            } finally {
                wasm.__wbindgen_free(deferred4_0, deferred4_1, 1);
            }
        }
        /**
         * See [`query_communities`].
         * @param {string} query
         * @param {number | null} [round]
         * @returns {string}
         */
        query_communities(query, round) {
            let deferred3_0;
            let deferred3_1;
            try {
                const ptr0 = passStringToWasm0(query, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
                const len0 = WASM_VECTOR_LEN;
                const ret = wasm.graph_query_communities(this.__wbg_ptr, ptr0, len0, isLikeNone(round) ? Number.MAX_SAFE_INTEGER : (round) >>> 0);
                var ptr2 = ret[0];
                var len2 = ret[1];
                if (ret[3]) {
                    ptr2 = 0; len2 = 0;
                    throw takeObject(ret[2]);
                }
                deferred3_0 = ptr2;
                deferred3_1 = len2;
                return getStringFromWasm0(ptr2, len2);
            } finally {
                wasm.__wbindgen_free(deferred3_0, deferred3_1, 1);
            }
        }
        /**
         * The columns of a SELECT as node ids (`vars`, `nulls`, `ids`, `reason`,
         * `union` in `options`).
         * @param {string} query
         * @param {string} options
         * @returns {QueryColumns}
         */
        query_edges(query, options) {
            const ptr0 = passStringToWasm0(query, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            const len0 = WASM_VECTOR_LEN;
            const ptr1 = passStringToWasm0(options, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            const len1 = WASM_VECTOR_LEN;
            const ret = wasm.graph_query_edges(this.__wbg_ptr, ptr0, len0, ptr1, len1);
            if (ret[2]) {
                throw takeObject(ret[1]);
            }
            return QueryColumns.__wrap(ret[0]);
        }
        /**
         * As [`query`], with explicit opt-in toggles: `reason` (OWL 2 QL
         * entailment) and `union_default` (union default graph — a pattern
         * outside `GRAPH` matches the merge of the default graph and every named
         * graph, the Virtuoso / GraphDB / Jena TDB mode; non-standard, so plain
         * [`Graph::query`] never does this).
         *
         * `limits` is optional JSON, `{"maxRowsHeld":…,"maxFetchBytes":…,"timeoutMs":…,
         * "maxResultRows":…}` with every key optional. A query that passes one throws a
         * `BudgetExceededError` (`budget`, `limit`, `reached`) and returns nothing in
         * part; `query_rows`, `query_rows_stream`, `query_partition`, `node_terms` and the
         * `"limits"` member of the edge options take the same. See `limits.rs`.
         * @param {string} query
         * @param {string} format
         * @param {boolean} reason
         * @param {boolean} union_default
         * @param {string | null} [limits]
         * @returns {string}
         */
        query_opts(query, format, reason, union_default, limits) {
            let deferred5_0;
            let deferred5_1;
            try {
                const ptr0 = passStringToWasm0(query, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
                const len0 = WASM_VECTOR_LEN;
                const ptr1 = passStringToWasm0(format, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
                const len1 = WASM_VECTOR_LEN;
                var ptr2 = isLikeNone(limits) ? 0 : passStringToWasm0(limits, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
                var len2 = WASM_VECTOR_LEN;
                const ret = wasm.graph_query_opts(this.__wbg_ptr, ptr0, len0, ptr1, len1, reason, union_default, ptr2, len2);
                var ptr4 = ret[0];
                var len4 = ret[1];
                if (ret[3]) {
                    ptr4 = 0; len4 = 0;
                    throw takeObject(ret[2]);
                }
                deferred5_0 = ptr4;
                deferred5_1 = len4;
                return getStringFromWasm0(ptr4, len4);
            } finally {
                wasm.__wbindgen_free(deferred5_0, deferred5_1, 1);
            }
        }
        /**
         * One chunk of a split query: the solutions whose `var` is one of `keys`
         * (term tokens, as the plan's keys query returned them), without the
         * query's top-level OFFSET/LIMIT. Same envelope as [`Graph::query`].
         * @param {string} query
         * @param {string} format
         * @param {boolean} reason
         * @param {string} _var
         * @param {string[]} keys
         * @param {string | null} [limits]
         * @returns {string}
         */
        query_partition(query, format, reason, _var, keys, limits) {
            let deferred7_0;
            let deferred7_1;
            try {
                const ptr0 = passStringToWasm0(query, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
                const len0 = WASM_VECTOR_LEN;
                const ptr1 = passStringToWasm0(format, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
                const len1 = WASM_VECTOR_LEN;
                const ptr2 = passStringToWasm0(_var, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
                const len2 = WASM_VECTOR_LEN;
                const ptr3 = passArrayJsValueToWasm0(keys, wasm.__wbindgen_malloc);
                const len3 = WASM_VECTOR_LEN;
                var ptr4 = isLikeNone(limits) ? 0 : passStringToWasm0(limits, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
                var len4 = WASM_VECTOR_LEN;
                const ret = wasm.graph_query_partition(this.__wbg_ptr, ptr0, len0, ptr1, len1, reason, ptr2, len2, ptr3, len3, ptr4, len4);
                var ptr6 = ret[0];
                var len6 = ret[1];
                if (ret[3]) {
                    ptr6 = 0; len6 = 0;
                    throw takeObject(ret[2]);
                }
                deferred7_0 = ptr6;
                deferred7_1 = len6;
                return getStringFromWasm0(ptr6, len6);
            } finally {
                wasm.__wbindgen_free(deferred7_0, deferred7_1, 1);
            }
        }
        /**
         * As [`query`], with OWL 2 QL entailment on (`rdfs:subClassOf` /
         * `subPropertyOf` / `domain` / `range` reasoning by query rewriting).
         * @param {string} query
         * @param {string} format
         * @returns {string}
         */
        query_reasoned(query, format) {
            let deferred4_0;
            let deferred4_1;
            try {
                const ptr0 = passStringToWasm0(query, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
                const len0 = WASM_VECTOR_LEN;
                const ptr1 = passStringToWasm0(format, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
                const len1 = WASM_VECTOR_LEN;
                const ret = wasm.graph_query_reasoned(this.__wbg_ptr, ptr0, len0, ptr1, len1);
                var ptr3 = ret[0];
                var len3 = ret[1];
                if (ret[3]) {
                    ptr3 = 0; len3 = 0;
                    throw takeObject(ret[2]);
                }
                deferred4_0 = ptr3;
                deferred4_1 = len3;
                return getStringFromWasm0(ptr3, len3);
            } finally {
                wasm.__wbindgen_free(deferred4_0, deferred4_1, 1);
            }
        }
        /**
         * Run a SELECT to a **result handle**: the rows stay dictionary ids and
         * [`QueryRows::page`] decodes a window on demand. See [`QueryRows`].
         * @param {string} query
         * @param {boolean} reason
         * @param {boolean} union_default
         * @param {string | null} [limits]
         * @returns {QueryRows}
         */
        query_rows(query, reason, union_default, limits) {
            const ptr0 = passStringToWasm0(query, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            const len0 = WASM_VECTOR_LEN;
            var ptr1 = isLikeNone(limits) ? 0 : passStringToWasm0(limits, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            var len1 = WASM_VECTOR_LEN;
            const ret = wasm.graph_query_rows(this.__wbg_ptr, ptr0, len0, reason, union_default, ptr1, len1);
            if (ret[2]) {
                throw takeObject(ret[1]);
            }
            return QueryRows.__wrap(ret[0]);
        }
        /**
         * As [`query_rows`](Self::query_rows), handing the rows to `on_rows` while
         * the query runs, so a page can show them before it ends: `on_rows(json)`
         * gets the first `wanted` rows decoded (the envelope of
         * [`QueryRows::page`] with `"total"`, the rows surfaced so far, and
         * `"partial":true`), in batches that double or every `every_ms`
         * milliseconds, then the count alone. A query with an aggregate or ORDER
         * BY has no row before its end and never calls it. Decoding the rows
         * reads their terms (a remote file pays that in requests), so keep
         * `wanted` to what is shown. `on_rows` must not call back into this graph.
         * @param {string} query
         * @param {boolean} reason
         * @param {boolean} union_default
         * @param {Function} on_rows
         * @param {number} wanted
         * @param {number} every_ms
         * @param {string | null} [limits]
         * @returns {QueryRows}
         */
        query_rows_stream(query, reason, union_default, on_rows, wanted, every_ms, limits) {
            try {
                const ptr0 = passStringToWasm0(query, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
                const len0 = WASM_VECTOR_LEN;
                var ptr1 = isLikeNone(limits) ? 0 : passStringToWasm0(limits, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
                var len1 = WASM_VECTOR_LEN;
                const ret = wasm.graph_query_rows_stream(this.__wbg_ptr, ptr0, len0, reason, union_default, addBorrowedObject(on_rows), wanted, every_ms, ptr1, len1);
                if (ret[2]) {
                    throw takeObject(ret[1]);
                }
                return QueryRows.__wrap(ret[0]);
            } finally {
                heap[stack_pointer++] = undefined;
            }
        }
        /**
         * See [`query_triples`].
         * @param {string | null} [subject]
         * @param {string | null} [predicate]
         * @param {string | null} [object]
         * @returns {string}
         */
        query_triples(subject, predicate, object) {
            let deferred5_0;
            let deferred5_1;
            try {
                var ptr0 = isLikeNone(subject) ? 0 : passStringToWasm0(subject, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
                var len0 = WASM_VECTOR_LEN;
                var ptr1 = isLikeNone(predicate) ? 0 : passStringToWasm0(predicate, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
                var len1 = WASM_VECTOR_LEN;
                var ptr2 = isLikeNone(object) ? 0 : passStringToWasm0(object, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
                var len2 = WASM_VECTOR_LEN;
                const ret = wasm.graph_query_triples(this.__wbg_ptr, ptr0, len0, ptr1, len1, ptr2, len2);
                var ptr4 = ret[0];
                var len4 = ret[1];
                if (ret[3]) {
                    ptr4 = 0; len4 = 0;
                    throw takeObject(ret[2]);
                }
                deferred5_0 = ptr4;
                deferred5_1 = len4;
                return getStringFromWasm0(ptr4, len4);
            } finally {
                wasm.__wbindgen_free(deferred5_0, deferred5_1, 1);
            }
        }
        /**
         * The card's `signals.quoted_triples` for this file, from its header: does
         * it hold quoted triples, and in which surfaces can an export write them.
         * @returns {string}
         */
        quoted_triples_signal() {
            let deferred1_0;
            let deferred1_1;
            try {
                const ret = wasm.graph_quoted_triples_signal(this.__wbg_ptr);
                deferred1_0 = ret[0];
                deferred1_1 = ret[1];
                return getStringFromWasm0(ret[0], ret[1]);
            } finally {
                wasm.__wbindgen_free(deferred1_0, deferred1_1, 1);
            }
        }
        /**
         * See [`reach`].
         * @param {string} predicate
         * @param {string} seeds
         * @param {boolean} reverse
         * @returns {string}
         */
        reach(predicate, seeds, reverse) {
            let deferred4_0;
            let deferred4_1;
            try {
                const ptr0 = passStringToWasm0(predicate, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
                const len0 = WASM_VECTOR_LEN;
                const ptr1 = passStringToWasm0(seeds, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
                const len1 = WASM_VECTOR_LEN;
                const ret = wasm.graph_reach(this.__wbg_ptr, ptr0, len0, ptr1, len1, reverse);
                var ptr3 = ret[0];
                var len3 = ret[1];
                if (ret[3]) {
                    ptr3 = 0; len3 = 0;
                    throw takeObject(ret[2]);
                }
                deferred4_0 = ptr3;
                deferred4_1 = len3;
                return getStringFromWasm0(ptr3, len3);
            } finally {
                wasm.__wbindgen_free(deferred4_0, deferred4_1, 1);
            }
        }
        /**
         * See [`reason`].
         * @param {string | null} [graph]
         * @returns {string}
         */
        reason(graph) {
            let deferred2_0;
            let deferred2_1;
            try {
                var ptr0 = isLikeNone(graph) ? 0 : passStringToWasm0(graph, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
                var len0 = WASM_VECTOR_LEN;
                const ret = wasm.graph_reason(this.__wbg_ptr, ptr0, len0);
                deferred2_0 = ret[0];
                deferred2_1 = ret[1];
                return getStringFromWasm0(ret[0], ret[1]);
            } finally {
                wasm.__wbindgen_free(deferred2_0, deferred2_1, 1);
            }
        }
        /**
         * See [`schema`] — the live (scanning) profile; prefer `schema_packed` when
         * the file carries a pyramid.
         * @returns {string}
         */
        schema() {
            let deferred2_0;
            let deferred2_1;
            try {
                const ret = wasm.graph_schema(this.__wbg_ptr);
                var ptr1 = ret[0];
                var len1 = ret[1];
                if (ret[3]) {
                    ptr1 = 0; len1 = 0;
                    throw takeObject(ret[2]);
                }
                deferred2_0 = ptr1;
                deferred2_1 = len1;
                return getStringFromWasm0(ptr1, len1);
            } finally {
                wasm.__wbindgen_free(deferred2_0, deferred2_1, 1);
            }
        }
        /**
         * Replace the query overlay with JSON [[ [s,p,o,g|null], present ], ...].
         * Supply only differences from this base. An empty array resets the view.
         * @param {string} rows
         */
        set_delta(rows) {
            const ptr0 = passStringToWasm0(rows, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            const len0 = WASM_VECTOR_LEN;
            const ret = wasm.graph_set_delta(this.__wbg_ptr, ptr0, len0);
            if (ret[1]) {
                throw takeObject(ret[0]);
            }
        }
        /**
         * See [`shacl`].
         * @param {string} shapes_turtle
         * @param {string | null | undefined} graph
         * @param {string} format
         * @returns {string}
         */
        shacl(shapes_turtle, graph, format) {
            let deferred5_0;
            let deferred5_1;
            try {
                const ptr0 = passStringToWasm0(shapes_turtle, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
                const len0 = WASM_VECTOR_LEN;
                var ptr1 = isLikeNone(graph) ? 0 : passStringToWasm0(graph, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
                var len1 = WASM_VECTOR_LEN;
                const ptr2 = passStringToWasm0(format, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
                const len2 = WASM_VECTOR_LEN;
                const ret = wasm.graph_shacl(this.__wbg_ptr, ptr0, len0, ptr1, len1, ptr2, len2);
                var ptr4 = ret[0];
                var len4 = ret[1];
                if (ret[3]) {
                    ptr4 = 0; len4 = 0;
                    throw takeObject(ret[2]);
                }
                deferred5_0 = ptr4;
                deferred5_1 = len4;
                return getStringFromWasm0(ptr4, len4);
            } finally {
                wasm.__wbindgen_free(deferred5_0, deferred5_1, 1);
            }
        }
        /**
         * Byte length of the TEXT_INDEX section, `0` when the file has none — a
         * header read, never a fault. The UI asks this to decide whether to offer
         * full-text search at all, and to state the cost before the first one.
         * `f64` because the section outgrows `u32`: causenet's is 1.88 GB.
         * @returns {number}
         */
        text_index_len() {
            const ret = wasm.graph_text_index_len(this.__wbg_ptr);
            return ret;
        }
        /**
         * Byte length of the TEXT_INDEX's leading **token table** — what a first
         * [`Graph::text_search_one`] actually faults, and therefore the only honest
         * number to quote as its cost. [`Graph::text_index_len`] is the whole
         * section, postings blob included, and overstates it 6.5× on
         * `epfl-infoscience` (195 MB section, 29 MB token table); the postings are
         * only ever fetched one list at a time. `0` when the file has no text index
         * or the length could not be read — the caller must then say nothing about
         * a token table rather than pass the section length off as one.
         * `f64` for the same reason as the section length: causenet's table is
         * 1.88 GB.
         * @returns {number}
         */
        text_index_token_table_len() {
            const ret = wasm.graph_text_index_token_table_len(this.__wbg_ptr);
            return ret;
        }
        /**
         * See [`text_search`].
         * @param {string[]} words
         * @param {string | null | undefined} contains_prefix
         * @param {number} limit
         * @returns {string}
         */
        text_search(words, contains_prefix, limit) {
            let deferred4_0;
            let deferred4_1;
            try {
                const ptr0 = passArrayJsValueToWasm0(words, wasm.__wbindgen_malloc);
                const len0 = WASM_VECTOR_LEN;
                var ptr1 = isLikeNone(contains_prefix) ? 0 : passStringToWasm0(contains_prefix, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
                var len1 = WASM_VECTOR_LEN;
                const ret = wasm.graph_text_search(this.__wbg_ptr, ptr0, len0, ptr1, len1, limit);
                var ptr3 = ret[0];
                var len3 = ret[1];
                if (ret[3]) {
                    ptr3 = 0; len3 = 0;
                    throw takeObject(ret[2]);
                }
                deferred4_0 = ptr3;
                deferred4_1 = len3;
                return getStringFromWasm0(ptr3, len3);
            } finally {
                wasm.__wbindgen_free(deferred4_0, deferred4_1, 1);
            }
        }
        /**
         * [`Graph::text_search`] from ONE phrase: whitespace splits it into words
         * and **every** word must match (AND), like `rete search --contains a b`.
         * One string in, one string out — that is what the remote twin's
         * hand-marshaled asyncify path can carry (a JS array marshaled raw is what
         * traps), and the UI is a single text box either way. Same JSON envelope.
         * @param {string} phrase
         * @param {number} limit
         * @returns {string}
         */
        text_search_one(phrase, limit) {
            let deferred3_0;
            let deferred3_1;
            try {
                const ptr0 = passStringToWasm0(phrase, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
                const len0 = WASM_VECTOR_LEN;
                const ret = wasm.graph_text_search_one(this.__wbg_ptr, ptr0, len0, limit);
                var ptr2 = ret[0];
                var len2 = ret[1];
                if (ret[3]) {
                    ptr2 = 0; len2 = 0;
                    throw takeObject(ret[2]);
                }
                deferred3_0 = ptr2;
                deferred3_1 = len2;
                return getStringFromWasm0(ptr2, len2);
            } finally {
                wasm.__wbindgen_free(deferred3_0, deferred3_1, 1);
            }
        }
        /**
         * See [`why_triples`].
         * @param {string | null} [subject]
         * @param {string | null} [predicate]
         * @param {string | null} [object]
         * @returns {string}
         */
        why_triples(subject, predicate, object) {
            let deferred5_0;
            let deferred5_1;
            try {
                var ptr0 = isLikeNone(subject) ? 0 : passStringToWasm0(subject, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
                var len0 = WASM_VECTOR_LEN;
                var ptr1 = isLikeNone(predicate) ? 0 : passStringToWasm0(predicate, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
                var len1 = WASM_VECTOR_LEN;
                var ptr2 = isLikeNone(object) ? 0 : passStringToWasm0(object, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
                var len2 = WASM_VECTOR_LEN;
                const ret = wasm.graph_why_triples(this.__wbg_ptr, ptr0, len0, ptr1, len1, ptr2, len2);
                var ptr4 = ret[0];
                var len4 = ret[1];
                if (ret[3]) {
                    ptr4 = 0; len4 = 0;
                    throw takeObject(ret[2]);
                }
                deferred5_0 = ptr4;
                deferred5_1 = len4;
                return getStringFromWasm0(ptr4, len4);
            } finally {
                wasm.__wbindgen_free(deferred5_0, deferred5_1, 1);
            }
        }
    }
    if (Symbol.dispose) Graph.prototype[Symbol.dispose] = Graph.prototype.free;
    exports.Graph = Graph;

    class QuadCursor {
        static __wrap(ptr) {
            const obj = Object.create(QuadCursor.prototype);
            obj.__wbg_ptr = ptr;
            QuadCursorFinalization.register(obj, obj.__wbg_ptr, obj);
            return obj;
        }
        __destroy_into_raw() {
            const ptr = this.__wbg_ptr;
            this.__wbg_ptr = 0;
            QuadCursorFinalization.unregister(this);
            return ptr;
        }
        free() {
            const ptr = this.__destroy_into_raw();
            wasm.__wbg_quadcursor_free(ptr, 0);
        }
        /**
         * Whether every selected graph has been streamed to its end.
         * @returns {boolean}
         */
        done() {
            const ret = wasm.quadcursor_done(this.__wbg_ptr);
            return ret !== 0;
        }
        /**
         * Up to `max` quads as a **flat** `string[]` of `[s, p, o, g, s, p, o, g, …]`
         * N-Triples term tokens, `g` being `""` for the default graph. Flat because
         * a nested array would allocate one JS array per quad for no gain — the
         * caller slices it into tuples as it yields them.
         *
         * An empty array means the stream is finished; keep calling until you get
         * one (that final call is what verifies no range fetch failed mid-dump).
         * @param {number | null} [max]
         * @returns {string[]}
         */
        next_batch(max) {
            const ret = wasm.quadcursor_next_batch(this.__wbg_ptr, isLikeNone(max) ? Number.MAX_SAFE_INTEGER : (max) >>> 0);
            if (ret[3]) {
                throw takeObject(ret[2]);
            }
            var v1 = getArrayJsValueFromWasm0(ret[0], ret[1]).slice();
            wasm.__wbindgen_free(ret[0], ret[1] * 4, 4);
            return v1;
        }
        /**
         * Up to `max` quads already serialized as N-Quads lines in **one** string —
         * the `.rete` → Oxigraph / N-Quads-file path. One string crossing per batch
         * instead of four per quad: no per-term JS string, no re-serialization in
         * JavaScript, and the terms are already canonical N-Triples tokens, so the
         * lines are emitted verbatim.
         *
         * An empty string means the stream is finished.
         * @param {number | null} [max]
         * @returns {string}
         */
        next_nquads(max) {
            let deferred2_0;
            let deferred2_1;
            try {
                const ret = wasm.quadcursor_next_nquads(this.__wbg_ptr, isLikeNone(max) ? Number.MAX_SAFE_INTEGER : (max) >>> 0);
                var ptr1 = ret[0];
                var len1 = ret[1];
                if (ret[3]) {
                    ptr1 = 0; len1 = 0;
                    throw takeObject(ret[2]);
                }
                deferred2_0 = ptr1;
                deferred2_1 = len1;
                return getStringFromWasm0(ptr1, len1);
            } finally {
                wasm.__wbindgen_free(deferred2_0, deferred2_1, 1);
            }
        }
        /**
         * How [`next_nquads`](Self::next_nquads) spells a quoted triple — the
         * values of `rete export --quoted-triple-syntax`:
         *
         * - `"rdf-star"`: `<<s p o>>`, the stored token, verbatim — what this cursor
         *   wrote before 0.8.
         * - `"rdf12"` (or `""`; the cursor's initial state, as in `rete export`):
         *   the RDF 1.2 triple term `<<( s p o )>>`, nested terms too,
         *   which current RDF 1.2 parsers (Oxigraph 0.5, Jena 5) load. RDF 1.2
         *   admits a triple term in object position only, so a quoted triple in a
         *   statement's subject/predicate (or in another's subject) makes the next
         *   call fail by name instead of writing a line nothing parses.
         *
         * Anything else is refused. A file whose header records no quoted triple
         * is written byte-for-byte the same under both.
         * @param {string} syntax
         */
        set_quoted_triple_syntax(syntax) {
            const ptr0 = passStringToWasm0(syntax, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            const len0 = WASM_VECTOR_LEN;
            const ret = wasm.quadcursor_set_quoted_triple_syntax(this.__wbg_ptr, ptr0, len0);
            if (ret[1]) {
                throw takeObject(ret[0]);
            }
        }
    }
    if (Symbol.dispose) QuadCursor.prototype[Symbol.dispose] = QuadCursor.prototype.free;
    exports.QuadCursor = QuadCursor;

    /**
     * The columns of a SELECT as node ids.
     */
    class QueryColumns {
        static __wrap(ptr) {
            const obj = Object.create(QueryColumns.prototype);
            obj.__wbg_ptr = ptr;
            QueryColumnsFinalization.register(obj, obj.__wbg_ptr, obj);
            return obj;
        }
        __destroy_into_raw() {
            const ptr = this.__wbg_ptr;
            this.__wbg_ptr = 0;
            QueryColumnsFinalization.unregister(this);
            return ptr;
        }
        free() {
            const ptr = this.__destroy_into_raw();
            wasm.__wbg_querycolumns_free(ptr, 0);
        }
        /**
         * Column `i`, in the order of `vars()`.
         * @param {number} i
         * @returns {Uint32Array}
         */
        column(i) {
            const ret = wasm.querycolumns_column(this.__wbg_ptr, i);
            if (ret[3]) {
                throw takeObject(ret[2]);
            }
            var v1 = getArrayU32FromWasm0(ret[0], ret[1]).slice();
            wasm.__wbindgen_free(ret[0], ret[1] * 4, 4);
            return v1;
        }
        /**
         * How many nodes the ids range over.
         * @returns {number}
         */
        node_count() {
            const ret = wasm.querycolumns_node_count(this.__wbg_ptr);
            return ret >>> 0;
        }
        /**
         * Dense numbering: the file's node id of each dense id.
         * @returns {Uint32Array | undefined}
         */
        nodes() {
            const ret = wasm.querycolumns_nodes(this.__wbg_ptr);
            let v1;
            if (ret[0] !== 0) {
                v1 = getArrayU32FromWasm0(ret[0], ret[1]).slice();
                wasm.__wbindgen_free(ret[0], ret[1] * 4, 4);
            }
            return v1;
        }
        /**
         * Null cells kept, or rows dropped.
         * @returns {number}
         */
        nulls() {
            const ret = wasm.querycolumns_nulls(this.__wbg_ptr);
            return ret >>> 0;
        }
        /**
         * Rows the query had.
         * @returns {number}
         */
        query_rows() {
            const ret = wasm.querycolumns_query_rows(this.__wbg_ptr);
            return ret >>> 0;
        }
        /**
         * The variables, a JSON array.
         * @returns {string}
         */
        vars() {
            let deferred1_0;
            let deferred1_1;
            try {
                const ret = wasm.querycolumns_vars(this.__wbg_ptr);
                deferred1_0 = ret[0];
                deferred1_1 = ret[1];
                return getStringFromWasm0(ret[0], ret[1]);
            } finally {
                wasm.__wbindgen_free(deferred1_0, deferred1_1, 1);
            }
        }
    }
    if (Symbol.dispose) QueryColumns.prototype[Symbol.dispose] = QueryColumns.prototype.free;
    exports.QueryColumns = QueryColumns;

    /**
     * A **lazy, resumable cursor** over the quads of an open `.rete` — the engine
     * side of `for await (const [s, p, o, g] of graph.dump())` in the JS client.
     *
     * # Why a cursor and not a callback
     *
     * [`Rete::dump_each`] already streams in constant memory, but a Rust callback
     * cannot be *paused* to hand control back to JavaScript: to feed a JS iterator
     * it would have to buffer every quad first, which is exactly the `Vec` that
     * [`Rete::dump`] builds and that OOMs on a large file. This wraps
     * [`Rete::query_batch`] instead, so the scan can be suspended between calls and
     * resumed in place — the whole resume state is one opaque `u64`, never a
     * whole-graph materialization anywhere in the pipeline.
     *
     * # Why batched (and not one call per quad)
     *
     * Each wasm→JS call costs far more than decoding a triple, and every returned
     * `String` becomes a fresh JS string. Pulling one quad per call would make the
     * boundary the bottleneck; pulling *all* of them would reintroduce the `Vec`.
     * So the JS wrapper asks for `DUMP_BATCH` quads at a time and yields them one
     * by one — bounded, amortized, and lazy. Memory is O(batch), not O(graph).
     *
     * # Cost model
     *
     * The dictionary is **not** prefetched whole: each batch faults only the
     * chunks its own terms live in, so taking five quads off the front costs five
     * quads' worth of dictionary rather than all of it. Index tiles fault in as the
     * scan advances and stay resident, and so do dictionary chunks, so an
     * **unfiltered** dump driven to the end still ends up fetching essentially the
     * whole file — that is inherent in exporting a graph.
     *
     * A **filtered** cursor (a bound `s` / `p` / `o`) is a different shape: the
     * scan routes to the one permutation that sorts on the bound prefix and drops
     * every tile whose synopsis proves it cannot match, from the tile directory,
     * *without fetching it*. On `cordis.rete` (801 MB, six named graphs) dumping
     * one predicate of one graph reads 16 MB where the unfiltered dump of that
     * graph reads 376 MB. Peak memory is O(faulted dictionary + index), never
     * O(quads), either way.
     * A SELECT answered to dictionary ids: the **result handle** of
     * [`Graph::query_rows`] and [`RemoteGraph::query_rows`].
     *
     * `query` evaluates a SELECT and decodes every term of every row to JSON; a
     * page of 25 rows of a 650,000-row result still costs the whole result's
     * dictionary chunks (181 MB for a class of the nanopub dump). The handle keeps
     * the rows as ids, with the exact row count, and `page(offset, limit)` decodes
     * one window, as one batch of chunk reads. What the query itself needs is
     * decoded as before (the keys of an ORDER BY, the inputs of a FILTER); the
     * other columns wait for the page. `free()` it when done.
     */
    class QueryRows {
        static __wrap(ptr) {
            const obj = Object.create(QueryRows.prototype);
            obj.__wbg_ptr = ptr;
            QueryRowsFinalization.register(obj, obj.__wbg_ptr, obj);
            return obj;
        }
        __destroy_into_raw() {
            const ptr = this.__wbg_ptr;
            this.__wbg_ptr = 0;
            QueryRowsFinalization.unregister(this);
            return ptr;
        }
        free() {
            const ptr = this.__destroy_into_raw();
            wasm.__wbg_queryrows_free(ptr, 0);
        }
        /**
         * The exact number of rows.
         * @returns {number}
         */
        len() {
            const ret = wasm.queryrows_len(this.__wbg_ptr);
            return ret;
        }
        /**
         * Rows `offset..offset + limit` (cut at the end), in the envelope of
         * `query(..., "json")`: `{"kind":"select","vars":[…],"rows":[{var:term}]}`
         * plus `"offset"` and `"total"`. Calling it again, or for another window,
         * reuses the dictionary chunks already read.
         * @param {number} offset
         * @param {number} limit
         * @returns {string}
         */
        page(offset, limit) {
            let deferred2_0;
            let deferred2_1;
            try {
                const ret = wasm.queryrows_page(this.__wbg_ptr, offset, limit);
                var ptr1 = ret[0];
                var len1 = ret[1];
                if (ret[3]) {
                    ptr1 = 0; len1 = 0;
                    throw takeObject(ret[2]);
                }
                deferred2_0 = ptr1;
                deferred2_1 = len1;
                return getStringFromWasm0(ptr1, len1);
            } finally {
                wasm.__wbindgen_free(deferred2_0, deferred2_1, 1);
            }
        }
        /**
         * The projected variables, a JSON array (for `SELECT *`, the variables
         * some row binds, in name order).
         * @returns {string}
         */
        vars() {
            let deferred1_0;
            let deferred1_1;
            try {
                const ret = wasm.queryrows_vars(this.__wbg_ptr);
                deferred1_0 = ret[0];
                deferred1_1 = ret[1];
                return getStringFromWasm0(ret[0], ret[1]);
            } finally {
                wasm.__wbindgen_free(deferred1_0, deferred1_1, 1);
            }
        }
    }
    if (Symbol.dispose) QueryRows.prototype[Symbol.dispose] = QueryRows.prototype.free;
    exports.QueryRows = QueryRows;

    /**
     * A remote `.rete` opened **once over HTTP range** and kept resident in the
     * worker, so repeated queries on the same URL reuse (a) the block cache — any
     * 64 KiB block fetched once is served from memory by [`BlockCacheReader`] — and
     * (b) the lazily faulted index tiles + decoded dictionary chunks that live
     * inside the resident [`Rete`]. The free [`sparql_url`] re-opens the file on
     * every call, so its block cache dies after one query; this handle keeps it.
     * The counting reader stays reachable so the worker can read cumulative
     * bytes/requests and show how little a cache-hit query actually fetched.
     * **Worker-only** (synchronous range-read XHR).
     */
    class RemoteGraph {
        __destroy_into_raw() {
            const ptr = this.__wbg_ptr;
            this.__wbg_ptr = 0;
            RemoteGraphFinalization.unregister(this);
            return ptr;
        }
        free() {
            const ptr = this.__destroy_into_raw();
            wasm.__wbg_remotegraph_free(ptr, 0);
        }
        /**
         * See [`card_url`] — the Dataset Card, over the resident handle's reader
         * (so the header range it already fetched is served from the block cache).
         * @returns {string | undefined}
         */
        card() {
            const ret = wasm.remotegraph_card(this.__wbg_ptr);
            if (ret[3]) {
                throw takeObject(ret[2]);
            }
            let v1;
            if (ret[0] !== 0) {
                v1 = getStringFromWasm0(ret[0], ret[1]).slice();
                wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
            }
            return v1;
        }
        /**
         * See [`card_and_build_url`] — card + build record over the resident
         * handle's reader, still one coalesced range (and served from the block
         * cache when the header range is already there).
         * @returns {string}
         */
        card_and_build() {
            let deferred2_0;
            let deferred2_1;
            try {
                const ret = wasm.remotegraph_card_and_build(this.__wbg_ptr);
                var ptr1 = ret[0];
                var len1 = ret[1];
                if (ret[3]) {
                    ptr1 = 0; len1 = 0;
                    throw takeObject(ret[2]);
                }
                deferred2_0 = ptr1;
                deferred2_1 = len1;
                return getStringFromWasm0(ptr1, len1);
            } finally {
                wasm.__wbindgen_free(deferred2_0, deferred2_1, 1);
            }
        }
        /**
         * The file's content hash (blake3-16, hex). The worker keys its session
         * cache by this rather than the URL, so two URLs of the same file share the
         * cache — and it's the stable key a future IndexedDB block store (L3) needs
         * to survive page reloads.
         * @returns {string}
         */
        content_hash() {
            let deferred1_0;
            let deferred1_1;
            try {
                const ret = wasm.remotegraph_content_hash(this.__wbg_ptr);
                deferred1_0 = ret[0];
                deferred1_1 = ret[1];
                return getStringFromWasm0(ret[0], ret[1]);
            } finally {
                wasm.__wbindgen_free(deferred1_0, deferred1_1, 1);
            }
        }
        /**
         * The graph as a CSR (`direction`: `"out"` or `"in"`, `simple`).
         * @param {string} options
         * @returns {CsrArrays}
         */
        csr(options) {
            const ptr0 = passStringToWasm0(options, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            const len0 = WASM_VECTOR_LEN;
            const ret = wasm.remotegraph_csr(this.__wbg_ptr, ptr0, len0);
            if (ret[2]) {
                throw takeObject(ret[1]);
            }
            return CsrArrays.__wrap(ret[0]);
        }
        /**
         * The same edges in chunks (`EdgeStream.next_chunk(maxEdges)`), for a graph
         * that should not be held whole. Dense numbering reads the index twice.
         * @param {string} options
         * @returns {EdgeStream}
         */
        edge_chunks(options) {
            const ptr0 = passStringToWasm0(options, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            const len0 = WASM_VECTOR_LEN;
            const ret = wasm.remotegraph_edge_chunks(this.__wbg_ptr, ptr0, len0);
            if (ret[2]) {
                throw takeObject(ret[1]);
            }
            return EdgeStream.__wrap(ret[0]);
        }
        /**
         * The edges as integer columns, no term decoded: every triple of the
         * graph whose object is a node (not a literal). `options` is a JSON object
         * (`predicates`, `graph`, `union`, `withPredicate`, `ids`: `"dense"` or
         * `"dictionary"`). See `rete_core::edges` and docs/graph-algorithms.md.
         * @param {string} options
         * @returns {EdgeArrays}
         */
        edges(options) {
            const ptr0 = passStringToWasm0(options, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            const len0 = WASM_VECTOR_LEN;
            const ret = wasm.remotegraph_edges(this.__wbg_ptr, ptr0, len0);
            if (ret[2]) {
                throw takeObject(ret[1]);
            }
            return EdgeArrays.__wrap(ret[0]);
        }
        /**
         * See [`Graph::gql_to_sparql`]. Resolving a bare name reads the file's
         * predicate list and schema section (a few small range reads, once).
         * @param {string} query
         * @returns {string}
         */
        gql_to_sparql(query) {
            let deferred3_0;
            let deferred3_1;
            try {
                const ptr0 = passStringToWasm0(query, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
                const len0 = WASM_VECTOR_LEN;
                const ret = wasm.remotegraph_gql_to_sparql(this.__wbg_ptr, ptr0, len0);
                var ptr2 = ret[0];
                var len2 = ret[1];
                if (ret[3]) {
                    ptr2 = 0; len2 = 0;
                    throw takeObject(ret[2]);
                }
                deferred3_0 = ptr2;
                deferred3_1 = len2;
                return getStringFromWasm0(ptr2, len2);
            } finally {
                wasm.__wbindgen_free(deferred3_0, deferred3_1, 1);
            }
        }
        /**
         * See [`graph_names`].
         * @returns {string}
         */
        graph_names() {
            let deferred2_0;
            let deferred2_1;
            try {
                const ret = wasm.remotegraph_graph_names(this.__wbg_ptr);
                var ptr1 = ret[0];
                var len1 = ret[1];
                if (ret[3]) {
                    ptr1 = 0; len1 = 0;
                    throw takeObject(ret[2]);
                }
                deferred2_0 = ptr1;
                deferred2_1 = len1;
                return getStringFromWasm0(ptr1, len1);
            } finally {
                wasm.__wbindgen_free(deferred2_0, deferred2_1, 1);
            }
        }
        /**
         * See [`info`] — read from the resident header, no extra fetch.
         * @returns {string}
         */
        info() {
            let deferred1_0;
            let deferred1_1;
            try {
                const ret = wasm.remotegraph_info(this.__wbg_ptr);
                deferred1_0 = ret[0];
                deferred1_1 = ret[1];
                return getStringFromWasm0(ret[0], ret[1]);
            } finally {
                wasm.__wbindgen_free(deferred1_0, deferred1_1, 1);
            }
        }
        /**
         * Open a remote `.rete` over HTTP range and keep it resident for repeated
         * querying. The first query faults in the dictionary chunks + index tiles it
         * needs; later queries on this handle reuse them and the block cache.
         *
         * `identity` and `passphrase` open an **age-encrypted** `.rete.age`: the
         * reader decrypts the 64 KiB chunks the query touches, so a ranged read
         * costs the same requests as a plain file. The identities are used for this
         * open alone. Without them the open throws, naming the reason.
         * @param {string} url
         * @param {string[] | null} [keys]
         * @param {string[] | null} [identity]
         * @param {string | null} [passphrase]
         */
        constructor(url, keys, identity, passphrase) {
            const ptr0 = passStringToWasm0(url, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            const len0 = WASM_VECTOR_LEN;
            var ptr1 = isLikeNone(keys) ? 0 : passArrayJsValueToWasm0(keys, wasm.__wbindgen_malloc);
            var len1 = WASM_VECTOR_LEN;
            var ptr2 = isLikeNone(identity) ? 0 : passArrayJsValueToWasm0(identity, wasm.__wbindgen_malloc);
            var len2 = WASM_VECTOR_LEN;
            var ptr3 = isLikeNone(passphrase) ? 0 : passStringToWasm0(passphrase, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            var len3 = WASM_VECTOR_LEN;
            const ret = wasm.remotegraph_new(ptr0, len0, ptr1, len1, ptr2, len2, ptr3, len3);
            if (ret[2]) {
                throw takeObject(ret[1]);
            }
            this.__wbg_ptr = ret[0];
            RemoteGraphFinalization.register(this, this.__wbg_ptr, this);
            return this;
        }
        /**
         * How many nodes the file numbers: its own node ids are `0..node_count`.
         * @returns {number}
         */
        node_count() {
            const ret = wasm.remotegraph_node_count(this.__wbg_ptr);
            return ret >>> 0;
        }
        /**
         * The terms of these file node ids, a JSON array (`null` for an unknown id).
         * @param {Uint32Array} ids
         * @param {string | null} [limits]
         * @returns {string}
         */
        node_terms(ids, limits) {
            let deferred4_0;
            let deferred4_1;
            try {
                const ptr0 = passArray32ToWasm0(ids, wasm.__wbindgen_malloc);
                const len0 = WASM_VECTOR_LEN;
                var ptr1 = isLikeNone(limits) ? 0 : passStringToWasm0(limits, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
                var len1 = WASM_VECTOR_LEN;
                const ret = wasm.remotegraph_node_terms(this.__wbg_ptr, ptr0, len0, ptr1, len1);
                var ptr3 = ret[0];
                var len3 = ret[1];
                if (ret[3]) {
                    ptr3 = 0; len3 = 0;
                    throw takeObject(ret[2]);
                }
                deferred4_0 = ptr3;
                deferred4_1 = len3;
                return getStringFromWasm0(ptr3, len3);
            } finally {
                wasm.__wbindgen_free(deferred4_0, deferred4_1, 1);
            }
        }
        /**
         * See [`Graph::partition_plan`]. Reads the dictionary entries of the
         * query's constants and the resident tile directory — no tile data.
         * @param {string} query
         * @param {string} _var
         * @returns {string}
         */
        partition_plan(query, _var) {
            let deferred4_0;
            let deferred4_1;
            try {
                const ptr0 = passStringToWasm0(query, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
                const len0 = WASM_VECTOR_LEN;
                const ptr1 = passStringToWasm0(_var, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
                const len1 = WASM_VECTOR_LEN;
                const ret = wasm.remotegraph_partition_plan(this.__wbg_ptr, ptr0, len0, ptr1, len1);
                var ptr3 = ret[0];
                var len3 = ret[1];
                if (ret[3]) {
                    ptr3 = 0; len3 = 0;
                    throw takeObject(ret[2]);
                }
                deferred4_0 = ptr3;
                deferred4_1 = len3;
                return getStringFromWasm0(ptr3, len3);
            } finally {
                wasm.__wbindgen_free(deferred4_0, deferred4_1, 1);
            }
        }
        /**
         * Compute [inserted, deleted, patch] as JSON. A null membership in
         * the patch removes a stored edit. Reapply committed rows with
         * set_delta before querying: planning clears the query overlay.
         * @param {string} rows
         * @param {string} text
         * @returns {string}
         */
        plan_update(rows, text) {
            let deferred4_0;
            let deferred4_1;
            try {
                const ptr0 = passStringToWasm0(rows, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
                const len0 = WASM_VECTOR_LEN;
                const ptr1 = passStringToWasm0(text, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
                const len1 = WASM_VECTOR_LEN;
                const ret = wasm.remotegraph_plan_update(this.__wbg_ptr, ptr0, len0, ptr1, len1);
                var ptr3 = ret[0];
                var len3 = ret[1];
                if (ret[3]) {
                    ptr3 = 0; len3 = 0;
                    throw takeObject(ret[2]);
                }
                deferred4_0 = ptr3;
                deferred4_1 = len3;
                return getStringFromWasm0(ptr3, len3);
            } finally {
                wasm.__wbindgen_free(deferred4_0, deferred4_1, 1);
            }
        }
        /**
         * The terms of these predicate ids (1-based), a JSON array.
         * @param {Uint32Array} ids
         * @returns {string}
         */
        predicate_terms(ids) {
            let deferred2_0;
            let deferred2_1;
            try {
                const ptr0 = passArray32ToWasm0(ids, wasm.__wbindgen_malloc);
                const len0 = WASM_VECTOR_LEN;
                const ret = wasm.remotegraph_predicate_terms(this.__wbg_ptr, ptr0, len0);
                deferred2_0 = ret[0];
                deferred2_1 = ret[1];
                return getStringFromWasm0(ret[0], ret[1]);
            } finally {
                wasm.__wbindgen_free(deferred2_0, deferred2_1, 1);
            }
        }
        /**
         * See [`prefix_search`] — over the resident, cached remote handle. Faults the
         * pyramid (where the label index lives) on the first call, then serves the
         * search from memory.
         * @param {string} prefix
         * @param {number} limit
         * @returns {string}
         */
        prefix_search(prefix, limit) {
            let deferred3_0;
            let deferred3_1;
            try {
                const ptr0 = passStringToWasm0(prefix, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
                const len0 = WASM_VECTOR_LEN;
                const ret = wasm.remotegraph_prefix_search(this.__wbg_ptr, ptr0, len0, limit);
                var ptr2 = ret[0];
                var len2 = ret[1];
                if (ret[3]) {
                    ptr2 = 0; len2 = 0;
                    throw takeObject(ret[2]);
                }
                deferred3_0 = ptr2;
                deferred3_1 = len2;
                return getStringFromWasm0(ptr2, len2);
            } finally {
                wasm.__wbindgen_free(deferred3_0, deferred3_1, 1);
            }
        }
        /**
         * See [`Graph::quads`] — the SAME lazy cursor, over the lazily range-read
         * remote handle.
         *
         * An **unfiltered** dump is not network-lazy and cannot be: it resolves
         * every term and visits every tile, so it ends up fetching essentially the
         * whole file (and what it faults stays resident). A **filtered** one is:
         * pass `s` / `p` / `o` and the scan routes to one permutation, keeps only
         * the tiles whose synopsis admits the bound components, and fetches those.
         * On `cordis.rete` (801 MB) one predicate of one named graph costs 16 MB
         * instead of 376 MB. To peek at an unfiltered graph, still prefer a `LIMIT`
         * query. Worker-only in the browser, like every other read here.
         * @param {string | null} [graph]
         * @param {string | null} [s]
         * @param {string | null} [p]
         * @param {string | null} [o]
         * @returns {QuadCursor}
         */
        quads(graph, s, p, o) {
            var ptr0 = isLikeNone(graph) ? 0 : passStringToWasm0(graph, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            var len0 = WASM_VECTOR_LEN;
            var ptr1 = isLikeNone(s) ? 0 : passStringToWasm0(s, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            var len1 = WASM_VECTOR_LEN;
            var ptr2 = isLikeNone(p) ? 0 : passStringToWasm0(p, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            var len2 = WASM_VECTOR_LEN;
            var ptr3 = isLikeNone(o) ? 0 : passStringToWasm0(o, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            var len3 = WASM_VECTOR_LEN;
            const ret = wasm.remotegraph_quads(this.__wbg_ptr, ptr0, len0, ptr1, len1, ptr2, len2, ptr3, len3);
            return QuadCursor.__wrap(ret);
        }
        /**
         * See [`sparql_url`] — same query, but over the resident, cached handle.
         * The incompleteness verdict is PER QUERY: reset the sticky failure flags
         * first, so one transient fetch failure fails only the query it happened
         * in — not every later query on this session (failed tiles/chunks are
         * never cached, so they retry here).
         * @param {string} query
         * @param {string} format
         * @returns {string}
         */
        query(query, format) {
            let deferred4_0;
            let deferred4_1;
            try {
                const ptr0 = passStringToWasm0(query, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
                const len0 = WASM_VECTOR_LEN;
                const ptr1 = passStringToWasm0(format, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
                const len1 = WASM_VECTOR_LEN;
                const ret = wasm.remotegraph_query(this.__wbg_ptr, ptr0, len0, ptr1, len1);
                var ptr3 = ret[0];
                var len3 = ret[1];
                if (ret[3]) {
                    ptr3 = 0; len3 = 0;
                    throw takeObject(ret[2]);
                }
                deferred4_0 = ptr3;
                deferred4_1 = len3;
                return getStringFromWasm0(ptr3, len3);
            } finally {
                wasm.__wbindgen_free(deferred4_0, deferred4_1, 1);
            }
        }
        /**
         * The columns of a SELECT as node ids (`vars`, `nulls`, `ids`, `reason`,
         * `union` in `options`).
         * @param {string} query
         * @param {string} options
         * @returns {QueryColumns}
         */
        query_edges(query, options) {
            const ptr0 = passStringToWasm0(query, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            const len0 = WASM_VECTOR_LEN;
            const ptr1 = passStringToWasm0(options, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            const len1 = WASM_VECTOR_LEN;
            const ret = wasm.remotegraph_query_edges(this.__wbg_ptr, ptr0, len0, ptr1, len1);
            if (ret[2]) {
                throw takeObject(ret[1]);
            }
            return QueryColumns.__wrap(ret[0]);
        }
        /**
         * As [`query`], with explicit opt-in toggles — see [`Graph::query_opts`].
         * With `union_default` on, a lazy remote read may fault the index tiles of
         * every named graph the union touches (the merge is strictly opt-in).
         * @param {string} query
         * @param {string} format
         * @param {boolean} reason
         * @param {boolean} union_default
         * @param {string | null} [limits]
         * @returns {string}
         */
        query_opts(query, format, reason, union_default, limits) {
            let deferred5_0;
            let deferred5_1;
            try {
                const ptr0 = passStringToWasm0(query, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
                const len0 = WASM_VECTOR_LEN;
                const ptr1 = passStringToWasm0(format, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
                const len1 = WASM_VECTOR_LEN;
                var ptr2 = isLikeNone(limits) ? 0 : passStringToWasm0(limits, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
                var len2 = WASM_VECTOR_LEN;
                const ret = wasm.remotegraph_query_opts(this.__wbg_ptr, ptr0, len0, ptr1, len1, reason, union_default, ptr2, len2);
                var ptr4 = ret[0];
                var len4 = ret[1];
                if (ret[3]) {
                    ptr4 = 0; len4 = 0;
                    throw takeObject(ret[2]);
                }
                deferred5_0 = ptr4;
                deferred5_1 = len4;
                return getStringFromWasm0(ptr4, len4);
            } finally {
                wasm.__wbindgen_free(deferred5_0, deferred5_1, 1);
            }
        }
        /**
         * See [`Graph::query_partition`].
         * @param {string} query
         * @param {string} format
         * @param {boolean} reason
         * @param {string} _var
         * @param {string[]} keys
         * @param {string | null} [limits]
         * @returns {string}
         */
        query_partition(query, format, reason, _var, keys, limits) {
            let deferred7_0;
            let deferred7_1;
            try {
                const ptr0 = passStringToWasm0(query, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
                const len0 = WASM_VECTOR_LEN;
                const ptr1 = passStringToWasm0(format, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
                const len1 = WASM_VECTOR_LEN;
                const ptr2 = passStringToWasm0(_var, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
                const len2 = WASM_VECTOR_LEN;
                const ptr3 = passArrayJsValueToWasm0(keys, wasm.__wbindgen_malloc);
                const len3 = WASM_VECTOR_LEN;
                var ptr4 = isLikeNone(limits) ? 0 : passStringToWasm0(limits, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
                var len4 = WASM_VECTOR_LEN;
                const ret = wasm.remotegraph_query_partition(this.__wbg_ptr, ptr0, len0, ptr1, len1, reason, ptr2, len2, ptr3, len3, ptr4, len4);
                var ptr6 = ret[0];
                var len6 = ret[1];
                if (ret[3]) {
                    ptr6 = 0; len6 = 0;
                    throw takeObject(ret[2]);
                }
                deferred7_0 = ptr6;
                deferred7_1 = len6;
                return getStringFromWasm0(ptr6, len6);
            } finally {
                wasm.__wbindgen_free(deferred7_0, deferred7_1, 1);
            }
        }
        /**
         * As [`query`], with OWL 2 QL entailment on (reason over the ontology while
         * reading only the bytes the rewritten query touches).
         * @param {string} query
         * @param {string} format
         * @returns {string}
         */
        query_reasoned(query, format) {
            let deferred4_0;
            let deferred4_1;
            try {
                const ptr0 = passStringToWasm0(query, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
                const len0 = WASM_VECTOR_LEN;
                const ptr1 = passStringToWasm0(format, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
                const len1 = WASM_VECTOR_LEN;
                const ret = wasm.remotegraph_query_reasoned(this.__wbg_ptr, ptr0, len0, ptr1, len1);
                var ptr3 = ret[0];
                var len3 = ret[1];
                if (ret[3]) {
                    ptr3 = 0; len3 = 0;
                    throw takeObject(ret[2]);
                }
                deferred4_0 = ptr3;
                deferred4_1 = len3;
                return getStringFromWasm0(ptr3, len3);
            } finally {
                wasm.__wbindgen_free(deferred4_0, deferred4_1, 1);
            }
        }
        /**
         * See [`Graph::query_rows`]. The query's reads happen here; each
         * [`QueryRows::page`] then reads the dictionary chunks of its own terms.
         * @param {string} query
         * @param {boolean} reason
         * @param {boolean} union_default
         * @param {string | null} [limits]
         * @returns {QueryRows}
         */
        query_rows(query, reason, union_default, limits) {
            const ptr0 = passStringToWasm0(query, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            const len0 = WASM_VECTOR_LEN;
            var ptr1 = isLikeNone(limits) ? 0 : passStringToWasm0(limits, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            var len1 = WASM_VECTOR_LEN;
            const ret = wasm.remotegraph_query_rows(this.__wbg_ptr, ptr0, len0, reason, union_default, ptr1, len1);
            if (ret[2]) {
                throw takeObject(ret[1]);
            }
            return QueryRows.__wrap(ret[0]);
        }
        /**
         * As [`query_rows`](Self::query_rows), handing the rows to `on_rows` while
         * the query runs, so a page can show them before it ends: `on_rows(json)`
         * gets the first `wanted` rows decoded (the envelope of
         * [`QueryRows::page`] with `"total"`, the rows surfaced so far, and
         * `"partial":true`), in batches that double or every `every_ms`
         * milliseconds, then the count alone. A query with an aggregate or ORDER
         * BY has no row before its end and never calls it. Decoding the rows
         * reads their terms (a remote file pays that in requests), so keep
         * `wanted` to what is shown. `on_rows` must not call back into this graph.
         * @param {string} query
         * @param {boolean} reason
         * @param {boolean} union_default
         * @param {Function} on_rows
         * @param {number} wanted
         * @param {number} every_ms
         * @param {string | null} [limits]
         * @returns {QueryRows}
         */
        query_rows_stream(query, reason, union_default, on_rows, wanted, every_ms, limits) {
            try {
                const ptr0 = passStringToWasm0(query, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
                const len0 = WASM_VECTOR_LEN;
                var ptr1 = isLikeNone(limits) ? 0 : passStringToWasm0(limits, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
                var len1 = WASM_VECTOR_LEN;
                const ret = wasm.remotegraph_query_rows_stream(this.__wbg_ptr, ptr0, len0, reason, union_default, addBorrowedObject(on_rows), wanted, every_ms, ptr1, len1);
                if (ret[2]) {
                    throw takeObject(ret[1]);
                }
                return QueryRows.__wrap(ret[0]);
            } finally {
                heap[stack_pointer++] = undefined;
            }
        }
        /**
         * See [`Graph::quoted_triples_signal`] — from the header the open already
         * holds, so no range read at all.
         * @returns {string}
         */
        quoted_triples_signal() {
            let deferred1_0;
            let deferred1_1;
            try {
                const ret = wasm.remotegraph_quoted_triples_signal(this.__wbg_ptr);
                deferred1_0 = ret[0];
                deferred1_1 = ret[1];
                return getStringFromWasm0(ret[0], ret[1]);
            } finally {
                wasm.__wbindgen_free(deferred1_0, deferred1_1, 1);
            }
        }
        /**
         * See [`schema_url`] — the **baked** schema pyramid over the resident
         * handle. Deliberately never falls back to the scanning [`schema`]: that
         * would drag the whole remote file across the wire.
         * @returns {string}
         */
        schema() {
            let deferred2_0;
            let deferred2_1;
            try {
                const ret = wasm.remotegraph_schema(this.__wbg_ptr);
                var ptr1 = ret[0];
                var len1 = ret[1];
                if (ret[3]) {
                    ptr1 = 0; len1 = 0;
                    throw takeObject(ret[2]);
                }
                deferred2_0 = ptr1;
                deferred2_1 = len1;
                return getStringFromWasm0(ptr1, len1);
            } finally {
                wasm.__wbindgen_free(deferred2_0, deferred2_1, 1);
            }
        }
        /**
         * Replace the query overlay with JSON [[ [s,p,o,g|null], present ], ...].
         * Supply only differences from this base. An empty array resets the view.
         * @param {string} rows
         */
        set_delta(rows) {
            const ptr0 = passStringToWasm0(rows, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            const len0 = WASM_VECTOR_LEN;
            const ret = wasm.remotegraph_set_delta(this.__wbg_ptr, ptr0, len0);
            if (ret[1]) {
                throw takeObject(ret[0]);
            }
        }
        /**
         * See [`shacl_url`] — validate over the resident handle. The default graph
         * validates lazily against the index (only the shapes' targets are
         * fetched), so a shape over a huge remote file stays cheap.
         * @param {string} shapes_turtle
         * @param {string | null | undefined} graph
         * @param {string} format
         * @returns {string}
         */
        shacl(shapes_turtle, graph, format) {
            let deferred5_0;
            let deferred5_1;
            try {
                const ptr0 = passStringToWasm0(shapes_turtle, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
                const len0 = WASM_VECTOR_LEN;
                var ptr1 = isLikeNone(graph) ? 0 : passStringToWasm0(graph, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
                var len1 = WASM_VECTOR_LEN;
                const ptr2 = passStringToWasm0(format, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
                const len2 = WASM_VECTOR_LEN;
                const ret = wasm.remotegraph_shacl(this.__wbg_ptr, ptr0, len0, ptr1, len1, ptr2, len2);
                var ptr4 = ret[0];
                var len4 = ret[1];
                if (ret[3]) {
                    ptr4 = 0; len4 = 0;
                    throw takeObject(ret[2]);
                }
                deferred5_0 = ptr4;
                deferred5_1 = len4;
                return getStringFromWasm0(ptr4, len4);
            } finally {
                wasm.__wbindgen_free(deferred5_0, deferred5_1, 1);
            }
        }
        /**
         * `{ fileLength, bytes, requests, base, serviceBytes, serviceRequests }` —
         * CUMULATIVE physical fetches
         * since this session opened. `serviceBytes` and `serviceRequests` are what
         * the `.rete` files opened for `SERVICE` blocks have read (every file this
         * instance opened, not only this session's); `bytes` and `requests` are
         * the graph itself. The worker diffs successive calls to report a
         * single query's traffic (a fully cached re-run adds ~0). `fileLength` is
         * the **graph's** length and `base` the byte offset it starts at: `0` for an
         * ordinary `.rete`, and the size of the HTML shell for a polyglot file.
         * @returns {string}
         */
        stats() {
            let deferred1_0;
            let deferred1_1;
            try {
                const ret = wasm.remotegraph_stats(this.__wbg_ptr);
                deferred1_0 = ret[0];
                deferred1_1 = ret[1];
                return getStringFromWasm0(ret[0], ret[1]);
            } finally {
                wasm.__wbindgen_free(deferred1_0, deferred1_1, 1);
            }
        }
        /**
         * See [`Graph::text_index_len`] — read from the resident header, so it
         * costs no fetch at all. Worth asking before [`RemoteGraph::text_search`]:
         * it is the size of the section the first search starts pulling over the
         * wire, so the UI can warn instead of surprising the user.
         * @returns {number}
         */
        text_index_len() {
            const ret = wasm.remotegraph_text_index_len(this.__wbg_ptr);
            return ret;
        }
        /**
         * See [`Graph::text_index_token_table_len`] — the figure to quote before
         * [`RemoteGraph::text_search`], because it is what that first search pulls
         * over the wire; the section length would promise the user several times
         * the real bill.
         *
         * Unlike [`RemoteGraph::text_index_len`] this is not free: the token
         * table's length lives in the section's first bytes, not the header, so it
         * costs ONE ≤10-byte range read (memoized). Trivial next to the table it
         * measures — but it *is* IO, so the asyncify path must drive this call
         * rather than treat it as a header field.
         * @returns {number}
         */
        text_index_token_table_len() {
            const ret = wasm.remotegraph_text_index_token_table_len(this.__wbg_ptr);
            return ret;
        }
        /**
         * See [`text_search`] — over the resident remote handle. Faults the TEXT_INDEX
         * token table on the first call, then fetches only the queried posting lists
         * (never the whole postings blob), serving repeat searches from memory.
         * @param {string[]} words
         * @param {string | null | undefined} contains_prefix
         * @param {number} limit
         * @returns {string}
         */
        text_search(words, contains_prefix, limit) {
            let deferred4_0;
            let deferred4_1;
            try {
                const ptr0 = passArrayJsValueToWasm0(words, wasm.__wbindgen_malloc);
                const len0 = WASM_VECTOR_LEN;
                var ptr1 = isLikeNone(contains_prefix) ? 0 : passStringToWasm0(contains_prefix, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
                var len1 = WASM_VECTOR_LEN;
                const ret = wasm.remotegraph_text_search(this.__wbg_ptr, ptr0, len0, ptr1, len1, limit);
                var ptr3 = ret[0];
                var len3 = ret[1];
                if (ret[3]) {
                    ptr3 = 0; len3 = 0;
                    throw takeObject(ret[2]);
                }
                deferred4_0 = ptr3;
                deferred4_1 = len3;
                return getStringFromWasm0(ptr3, len3);
            } finally {
                wasm.__wbindgen_free(deferred4_0, deferred4_1, 1);
            }
        }
        /**
         * See [`Graph::text_search_one`] — over the resident remote handle, with
         * the same token-table-then-posting-lists fault pattern as
         * [`RemoteGraph::text_search`]. This is the shape the playground's raw
         * asyncify glue drives: one string in, one string out, marshaled once.
         * @param {string} phrase
         * @param {number} limit
         * @returns {string}
         */
        text_search_one(phrase, limit) {
            let deferred3_0;
            let deferred3_1;
            try {
                const ptr0 = passStringToWasm0(phrase, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
                const len0 = WASM_VECTOR_LEN;
                const ret = wasm.remotegraph_text_search_one(this.__wbg_ptr, ptr0, len0, limit);
                var ptr2 = ret[0];
                var len2 = ret[1];
                if (ret[3]) {
                    ptr2 = 0; len2 = 0;
                    throw takeObject(ret[2]);
                }
                deferred3_0 = ptr2;
                deferred3_1 = len2;
                return getStringFromWasm0(ptr2, len2);
            } finally {
                wasm.__wbindgen_free(deferred3_0, deferred3_1, 1);
            }
        }
    }
    if (Symbol.dispose) RemoteGraph.prototype[Symbol.dispose] = RemoteGraph.prototype.free;
    exports.RemoteGraph = RemoteGraph;

    /**
     * Module init: route Rust panics to `console.error` with their message and
     * location. In release wasm a panic otherwise aborts as a bare
     * `RuntimeError: unreachable` with no clue where — this turns that into a
     * `rete-wasm panic: panicked at '…', src/…:line` line in the devtools console,
     * so an intermittent first-query crash (e.g. a parser tripping on a flaky
     * range read) can actually be diagnosed.
     */
    function __start() {
        wasm.__start();
    }
    exports.__start = __start;

    /**
     * Build a complete `.rete` file image from RDF text, entirely in the browser.
     *
     * `format` is `"nt"` (N-Triples), `"nq"` (N-Quads; named graphs become a
     * dataset), or `"ttl"` (Turtle). Returns the file bytes (a `Uint8Array`),
     * ready to download or to hand straight back to the query functions. The wasm
     * build has no zstd *encoder*, so sections are written uncompressed (codec
     * `NONE`) — larger than a CLI build of the same data, but every reader
     * accepts it; rebuild with `rete build` for a compressed file.
     * @param {string} text
     * @param {string} format
     * @returns {Uint8Array}
     */
    function build(text, format) {
        const ptr0 = passStringToWasm0(text, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ptr1 = passStringToWasm0(format, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len1 = WASM_VECTOR_LEN;
        const ret = wasm.build(ptr0, len0, ptr1, len1);
        if (ret[3]) {
            throw takeObject(ret[2]);
        }
        var v3 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
        return v3;
    }
    exports.build = build;

    /**
     * [`build_with_card_syntax`] for input held as **bytes**: any text format
     * (UTF-8, as `text` would be) or `"jelly"`, the binary Jelly RDF stream
     * format, which has no text form and so cannot go through the `&str`
     * builders. Same card and quoted-triple rules, same file out. The Jelly
     * reader is the one `rete build` uses ([`rete_core::ingest::parse_jelly_bytes`]);
     * the whole file must be in memory, as every browser build is. `blobs` is
     * [`build_with_card_syntax`]'s.
     * @param {Uint8Array} bytes
     * @param {string} format
     * @param {string} card_json
     * @param {string} quoted_triple_syntax
     * @param {any} blobs
     * @param {string | null} [seal_key]
     * @returns {Uint8Array}
     */
    function build_bytes(bytes, format, card_json, quoted_triple_syntax, blobs, seal_key) {
        const ptr0 = passArray8ToWasm0(bytes, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ptr1 = passStringToWasm0(format, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len1 = WASM_VECTOR_LEN;
        const ptr2 = passStringToWasm0(card_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len2 = WASM_VECTOR_LEN;
        const ptr3 = passStringToWasm0(quoted_triple_syntax, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len3 = WASM_VECTOR_LEN;
        var ptr4 = isLikeNone(seal_key) ? 0 : passStringToWasm0(seal_key, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        var len4 = WASM_VECTOR_LEN;
        const ret = wasm.build_bytes(ptr0, len0, ptr1, len1, ptr2, len2, ptr3, len3, addHeapObject(blobs), ptr4, len4);
        if (ret[3]) {
            throw takeObject(ret[2]);
        }
        var v6 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
        return v6;
    }
    exports.build_bytes = build_bytes;

    /**
     * [`build`], but the file carries a **Dataset Card** written from
     * `card_json` — the same document `rete build --card-file` takes, validated
     * by the same rules ([`rete_core::card::validate_curated_card`]), so a card
     * authored in the browser is one the CLI would also have accepted.
     *
     * What the browser can and cannot put in a card, stated plainly because the
     * difference matters to whoever reads the file afterwards:
     *
     * - **Curated fields travel in full** — title, description, licence, source,
     *   version, creators, publisher, DOI, citation, keywords, theme, the `extra`
     *   bag, everything on [`rete_core::card::CURATED_CARD_FIELDS`].
     * - **The four counts are measured, not asserted**: `triple_count`,
     *   `quad_count`, `named_graph_count` and `term_count` come from the build's
     *   own [`BuildStats`](rete_core::ingest::BuildStats), and any values supplied
     *   for them would be ignored (they are not curated fields, so supplying them
     *   is already an error). `format_version` is stamped by the writer.
     * - **The derived profile is NOT written.** Predicates, classes,
     *   vocabularies, datatypes, languages, class links, hubs, signals and the
     *   tiered starter-query library are absent. Their absence is honest absence:
     *   the card simply does not carry those keys, exactly as a `rete merge` card
     *   does not. Call [`build_with_derived_card`] instead to compute them here —
     *   this function stays curated-only so its bytes never change under a caller
     *   who did not ask for the extra passes.
     * - **No build-info section** (kind 7) is written: its cost figures come from
     *   measuring the starter queries, and there are none to measure.
     *
     * Pass an empty string for no card — byte-identical to [`build`].
     * @param {string} text
     * @param {string} format
     * @param {string} card_json
     * @returns {Uint8Array}
     */
    function build_with_card(text, format, card_json) {
        const ptr0 = passStringToWasm0(text, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ptr1 = passStringToWasm0(format, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len1 = WASM_VECTOR_LEN;
        const ptr2 = passStringToWasm0(card_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len2 = WASM_VECTOR_LEN;
        const ret = wasm.build_with_card(ptr0, len0, ptr1, len1, ptr2, len2);
        if (ret[3]) {
            throw takeObject(ret[2]);
        }
        var v4 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
        return v4;
    }
    exports.build_with_card = build_with_card;

    /**
     * [`build_with_card`], reading Turtle/TriG `<< … >>` in the named surface —
     * the browser half of `rete build --quoted-triple-syntax`, same two values:
     *
     * - `"rdf12"` (or `""`, the default): the **RDF 1.2** reader. `<<( s p o )>>`
     *   is a triple term, `<< s p o >>` a reifier (a blank node `rdf:reifies` the
     *   triple term), `{| … |}` an annotation, `"…"@lang--dir` a directional
     *   literal. Byte-identical to [`build_with_card`].
     * - `"rdf-star"`: `<< s p o >>` is a quoted triple, as every release before
     *   0.8 read it by default.
     *
     * The same Turtle file is two different graphs under the two values, and
     * nothing in the bytes says which was meant, so the caller can choose (see
     * [`reifier_notice`] for telling a caller who did not). N-Triples and N-Quads
     * ignore the choice (their reader takes both spellings). Anything else is
     * refused by name.
     *
     * `blobs`, optional, is `rete build --blobs[=MIN]`: `true` (16 KiB) or a whole
     * number of bytes; left out, `null` or `false` writes no blob section.
     *
     * `seal_key`, optional, is `rete build --seal-key`: the key as 64 hex characters.
     * Every canonical `xsd:base64Binary` literal is then sealed (see `rete_core::seal`);
     * one that cannot be sealed fails the build by name. It may instead be the JSON
     * text of a plan, `{"keys": {"0": hex, "1": hex}, "predicates": {iri: slot},
     * "base64": slot | null}` (`rete_core::seal::SealPlan::from_spec`): the literal
     * objects of those predicates are sealed under their slot's key.
     * @param {string} text
     * @param {string} format
     * @param {string} card_json
     * @param {string} quoted_triple_syntax
     * @param {any} blobs
     * @param {string | null} [seal_key]
     * @returns {Uint8Array}
     */
    function build_with_card_syntax(text, format, card_json, quoted_triple_syntax, blobs, seal_key) {
        const ptr0 = passStringToWasm0(text, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ptr1 = passStringToWasm0(format, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len1 = WASM_VECTOR_LEN;
        const ptr2 = passStringToWasm0(card_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len2 = WASM_VECTOR_LEN;
        const ptr3 = passStringToWasm0(quoted_triple_syntax, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len3 = WASM_VECTOR_LEN;
        var ptr4 = isLikeNone(seal_key) ? 0 : passStringToWasm0(seal_key, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        var len4 = WASM_VECTOR_LEN;
        const ret = wasm.build_with_card_syntax(ptr0, len0, ptr1, len1, ptr2, len2, ptr3, len3, addHeapObject(blobs), ptr4, len4);
        if (ret[3]) {
            throw takeObject(ret[2]);
        }
        var v6 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
        return v6;
    }
    exports.build_with_card_syntax = build_with_card_syntax;

    /**
     * [`build_with_card`], but the card also carries the **auto-derived profile**
     * — the half a browser build used to have to do without (#152).
     *
     * Predicates, classes, vocabularies, datatypes, languages, the class-link
     * quotient, hubs, the affordance signals, and the tiered starter-query
     * library are all computed here, by exactly the code `rete build --card`
     * runs ([`rete_core::card::derive_card`]). On the same graph with the same
     * curated document, the metadata section this writes is **byte-identical** to
     * the CLI's.
     *
     * Two honest differences remain, and neither is derivation:
     *
     * - **Sections are uncompressed** (the wasm build has no zstd *encoder*), so
     *   the file is larger than a CLI build of the same graph. Every reader
     *   accepts it.
     * - **The build record has no starter-query costs**: they come from *running*
     *   the starter queries, which is a benchmark, not a build. Everything else
     *   in the record is there (see `finish_build`).
     *
     * # Why this is a separate function
     *
     * Derivation walks the graph twice more. In a browser, on a paste the user is
     * waiting on, that is a cost they should choose — so [`build_with_card`]
     * keeps writing exactly the bytes it always has, and this is the opt-in.
     *
     * Pass an empty string for `card_json` to derive a profile-only card with no
     * curated fields (the equivalent of a bare `rete build --card`).
     * @param {string} text
     * @param {string} format
     * @param {string} card_json
     * @returns {Uint8Array}
     */
    function build_with_derived_card(text, format, card_json) {
        const ptr0 = passStringToWasm0(text, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ptr1 = passStringToWasm0(format, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len1 = WASM_VECTOR_LEN;
        const ptr2 = passStringToWasm0(card_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len2 = WASM_VECTOR_LEN;
        const ret = wasm.build_with_derived_card(ptr0, len0, ptr1, len1, ptr2, len2);
        if (ret[3]) {
            throw takeObject(ret[2]);
        }
        var v4 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
        return v4;
    }
    exports.build_with_derived_card = build_with_derived_card;

    /**
     * The embedded **Dataset Card** — the file's own self-description (title,
     * description, license, provenance, counts, example queries) as the JSON text
     * it was written with, or `undefined` when the file carries none. Reads the
     * metadata section straight out of the buffer.
     * @param {Uint8Array} bytes
     * @returns {string | undefined}
     */
    function card(bytes) {
        const ptr0 = passArray8ToWasm0(bytes, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.card(ptr0, len0);
        if (ret[3]) {
            throw takeObject(ret[2]);
        }
        let v2;
        if (ret[0] !== 0) {
            v2 = getStringFromWasm0(ret[0], ret[1]).slice();
            wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
        }
        return v2;
    }
    exports.card = card;

    /**
     * [`card_and_build_url`] for an image already in memory — no I/O at all.
     * @param {Uint8Array} bytes
     * @returns {string}
     */
    function card_and_build(bytes) {
        let deferred3_0;
        let deferred3_1;
        try {
            const ptr0 = passArray8ToWasm0(bytes, wasm.__wbindgen_malloc);
            const len0 = WASM_VECTOR_LEN;
            const ret = wasm.card_and_build(ptr0, len0);
            var ptr2 = ret[0];
            var len2 = ret[1];
            if (ret[3]) {
                ptr2 = 0; len2 = 0;
                throw takeObject(ret[2]);
            }
            deferred3_0 = ptr2;
            deferred3_1 = len2;
            return getStringFromWasm0(ptr2, len2);
        } finally {
            wasm.__wbindgen_free(deferred3_0, deferred3_1, 1);
        }
    }
    exports.card_and_build = card_and_build;

    /**
     * The Dataset Card **and the build record** of a remote `.rete`, in the same
     * budget as the card alone: one header read, then **one coalesced range**
     * covering both sections — the writer lays the kind-7 build-info immediately
     * after the metadata precisely so this holds
     * ([`rete_core::range::read_card_and_build_info_ranged`], pinned by a
     * `rete-core` test). Reading the two separately would have made the CARD tier
     * cost three requests instead of two, which is why there is one export rather
     * than a second `build_info_url`.
     *
     * JSON envelope:
     * `{"schemaVersion":1,"card":<text|null>,"build":<text|null>,"text_index":{…}}`.
     * `card` and `build` are the sections' **own bytes** as text, not a
     * re-serialization — the card a client displays is the card the file holds.
     * `text_index` is the one thing the file does *not* store about itself and this
     * reader measures instead (see the private `text_index_json`). Worker-only
     * (synchronous XHR).
     * @param {string} url
     * @returns {string}
     */
    function card_and_build_url(url) {
        let deferred3_0;
        let deferred3_1;
        try {
            const ptr0 = passStringToWasm0(url, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            const len0 = WASM_VECTOR_LEN;
            const ret = wasm.card_and_build_url(ptr0, len0);
            var ptr2 = ret[0];
            var len2 = ret[1];
            if (ret[3]) {
                ptr2 = 0; len2 = 0;
                throw takeObject(ret[2]);
            }
            deferred3_0 = ptr2;
            deferred3_1 = len2;
            return getStringFromWasm0(ptr2, len2);
        } finally {
            wasm.__wbindgen_free(deferred3_0, deferred3_1, 1);
        }
    }
    exports.card_and_build_url = card_and_build_url;

    /**
     * The embedded **Dataset Card of a remote `.rete`**, in **two small range
     * requests**: the header, then the metadata section it points at — never the
     * dictionary, index, or pyramid. This is the index-free CARD tier: a client
     * learns what a multi-gigabyte graph *is* for a few KB. `undefined` when the
     * file carries no card. Worker-only (synchronous XHR).
     * @param {string} url
     * @returns {string | undefined}
     */
    function card_url(url) {
        const ptr0 = passStringToWasm0(url, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.card_url(ptr0, len0);
        if (ret[3]) {
            throw takeObject(ret[2]);
        }
        let v2;
        if (ret[0] !== 0) {
            v2 = getStringFromWasm0(ret[0], ret[1]).slice();
            wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
        }
        return v2;
    }
    exports.card_url = card_url;

    /**
     * **Index-free schema coherence (Tier-0)** over an in-memory `.rete`: read only
     * the header + pyramid-meta (never the dictionary or the triple index) and report
     * schema-level incoherent points (subClassOf cycles, unsatisfiable classes).
     * Errors if the file ships no schema pyramid.
     * @param {Uint8Array} bytes
     * @returns {string}
     */
    function check_schema(bytes) {
        let deferred3_0;
        let deferred3_1;
        try {
            const ptr0 = passArray8ToWasm0(bytes, wasm.__wbindgen_malloc);
            const len0 = WASM_VECTOR_LEN;
            const ret = wasm.check_schema(ptr0, len0);
            var ptr2 = ret[0];
            var len2 = ret[1];
            if (ret[3]) {
                ptr2 = 0; len2 = 0;
                throw takeObject(ret[2]);
            }
            deferred3_0 = ptr2;
            deferred3_1 = len2;
            return getStringFromWasm0(ptr2, len2);
        } finally {
            wasm.__wbindgen_free(deferred3_0, deferred3_1, 1);
        }
    }
    exports.check_schema = check_schema;

    /**
     * **Index-free schema coherence (Tier-0) over a remote `.rete` URL.** Reads only
     * TWO ranges — the header and the trailing schema block (the header records its
     * length) — never the dictionary, the community summary, or the triple index. So
     * it's a flat **~1–8 KB at any graph size** (8.1 KB of a 48.8 MB file; see
     * docs/BENCHMARK.md), making it the cheap "is the ontology coherent?" gate.
     * Worker-only (synchronous XHR); a failed range fetch is an error, never a false
     * "coherent".
     * @param {string} url
     * @returns {string}
     */
    function check_schema_url(url) {
        let deferred3_0;
        let deferred3_1;
        try {
            const ptr0 = passStringToWasm0(url, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            const len0 = WASM_VECTOR_LEN;
            const ret = wasm.check_schema_url(ptr0, len0);
            var ptr2 = ret[0];
            var len2 = ret[1];
            if (ret[3]) {
                ptr2 = 0; len2 = 0;
                throw takeObject(ret[2]);
            }
            deferred3_0 = ptr2;
            deferred3_1 = len2;
            return getStringFromWasm0(ptr2, len2);
        } finally {
            wasm.__wbindgen_free(deferred3_0, deferred3_1, 1);
        }
    }
    exports.check_schema_url = check_schema_url;

    /**
     * Recompute the Louvain community decomposition and report, per community, its
     * member-subject count and triple count. Powers the "split by community"
     * strategy view in the playground. JSON:
     * `[{ "community": N, "size": M, "triples": K }, ...]`, ordered by community id.
     *
     * `round` selects the dendrogram granularity; `None` chooses the round for the
     * default tile budget (the same choice the native build makes).
     * @param {Uint8Array} bytes
     * @param {number | null} [round]
     * @returns {string}
     */
    function communities(bytes, round) {
        let deferred3_0;
        let deferred3_1;
        try {
            const ptr0 = passArray8ToWasm0(bytes, wasm.__wbindgen_malloc);
            const len0 = WASM_VECTOR_LEN;
            const ret = wasm.communities(ptr0, len0, isLikeNone(round) ? Number.MAX_SAFE_INTEGER : (round) >>> 0);
            var ptr2 = ret[0];
            var len2 = ret[1];
            if (ret[3]) {
                ptr2 = 0; len2 = 0;
                throw takeObject(ret[2]);
            }
            deferred3_0 = ptr2;
            deferred3_1 = len2;
            return getStringFromWasm0(ptr2, len2);
        } finally {
            wasm.__wbindgen_free(deferred3_0, deferred3_1, 1);
        }
    }
    exports.communities = communities;

    /**
     * Translate a read-only **Cypher subset** query to SPARQL — the translator
     * behind `rete cypher` (see `rete_core::cypher`). Nothing is evaluated: run the
     * returned SPARQL like any other query. Throws with a readable message when the
     * query is outside the subset or a name cannot be resolved.
     *
     * `names` is JSON saying how labels, relationship types and properties become
     * IRIs (`""` is the same as `{}`):
     * - `{"base": "http://ex/"}` or `{}`: a bare name `X` is `<base + X>`.
     * - `{"classes": [...], "predicates": [...]}`: names are looked up among these
     *   IRIs (a schema's classes and predicates) by local name, then by
     *   `"labels": {iri: label}`, exact first, then ignoring case and punctuation.
     *   `"typePredicate"` sets what a label types with (default `rdf:type`).
     * @param {string} query
     * @param {string} names
     * @returns {string}
     */
    function cypher_to_sparql(query, names) {
        let deferred4_0;
        let deferred4_1;
        try {
            const ptr0 = passStringToWasm0(query, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            const len0 = WASM_VECTOR_LEN;
            const ptr1 = passStringToWasm0(names, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            const len1 = WASM_VECTOR_LEN;
            const ret = wasm.cypher_to_sparql(ptr0, len0, ptr1, len1);
            var ptr3 = ret[0];
            var len3 = ret[1];
            if (ret[3]) {
                ptr3 = 0; len3 = 0;
                throw takeObject(ret[2]);
            }
            deferred4_0 = ptr3;
            deferred4_1 = len3;
            return getStringFromWasm0(ptr3, len3);
        } finally {
            wasm.__wbindgen_free(deferred4_0, deferred4_1, 1);
        }
    }
    exports.cypher_to_sparql = cypher_to_sparql;

    /**
     * The file's byte layout, for the playground's byte-map view. JSON:
     * `{ "fileLength": N, "segments": [ { "kind", "label", "offset", "len" } ] }`
     * — segments sorted by offset; uncovered bytes are container framing.
     * @param {Uint8Array} bytes
     * @returns {string}
     */
    function file_layout(bytes) {
        let deferred3_0;
        let deferred3_1;
        try {
            const ptr0 = passArray8ToWasm0(bytes, wasm.__wbindgen_malloc);
            const len0 = WASM_VECTOR_LEN;
            const ret = wasm.file_layout(ptr0, len0);
            var ptr2 = ret[0];
            var len2 = ret[1];
            if (ret[3]) {
                ptr2 = 0; len2 = 0;
                throw takeObject(ret[2]);
            }
            deferred3_0 = ptr2;
            deferred3_1 = len2;
            return getStringFromWasm0(ptr2, len2);
        } finally {
            wasm.__wbindgen_free(deferred3_0, deferred3_1, 1);
        }
    }
    exports.file_layout = file_layout;

    /**
     * The **true byte length of a remote `.rete`**, in 1–2 tiny range requests —
     * derived from the file's *own* header (the issue-#95 probe: sections are
     * back-to-back and the file ends with the 4-byte `RETE` footer), never from
     * the transport's numbers, which may describe a compressed representation
     * (GitHub Pages HEADs a 71 MB file as its 58 MB gzip) or be hidden from
     * cross-origin JS entirely. This is how a UI can say what "download the whole
     * file" actually costs **before** committing to it.
     * JSON: `{ "schemaVersion": 1, "fileLength": <bytes> }`. Worker-only
     * (synchronous XHR in the sync build).
     * @param {string} url
     * @returns {string}
     */
    function file_len_url(url) {
        let deferred3_0;
        let deferred3_1;
        try {
            const ptr0 = passStringToWasm0(url, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            const len0 = WASM_VECTOR_LEN;
            const ret = wasm.file_len_url(ptr0, len0);
            var ptr2 = ret[0];
            var len2 = ret[1];
            if (ret[3]) {
                ptr2 = 0; len2 = 0;
                throw takeObject(ret[2]);
            }
            deferred3_0 = ptr2;
            deferred3_1 = len2;
            return getStringFromWasm0(ptr2, len2);
        } finally {
            wasm.__wbindgen_free(deferred3_0, deferred3_1, 1);
        }
    }
    exports.file_len_url = file_len_url;

    /**
     * Drop a registration made by [`register_local_file`]. Releases this wasm
     * instance's reference to the `Blob`; any open handle over it stops working.
     * @param {string} url
     * @returns {boolean}
     */
    function forget_local_file(url) {
        const ptr0 = passStringToWasm0(url, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.forget_local_file(ptr0, len0);
        return ret !== 0;
    }
    exports.forget_local_file = forget_local_file;

    /**
     * Translate a **GQL** (ISO/IEC 39075) read query to SPARQL against a
     * vocabulary given as JSON, the way [`cypher_to_sparql`] does: the playground's
     * GQL tab has the dataset's schema, not the file, at hand. Nothing is
     * evaluated. Throws with a readable message when the query is outside what is
     * read or a name cannot be resolved. A file in hand translates with
     * `Graph.gql_to_sparql(query)`, which reads the names from the file itself.
     *
     * `names` is `{"classes": [...], "predicates": [...], "labels": {iri: label},
     * "typePredicate": iri}`, exactly what `cypher_to_sparql` takes; both look a
     * bare name up with the same routine.
     * @param {string} query
     * @param {string} names
     * @returns {string}
     */
    function gql_to_sparql(query, names) {
        let deferred4_0;
        let deferred4_1;
        try {
            const ptr0 = passStringToWasm0(query, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            const len0 = WASM_VECTOR_LEN;
            const ptr1 = passStringToWasm0(names, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            const len1 = WASM_VECTOR_LEN;
            const ret = wasm.gql_to_sparql(ptr0, len0, ptr1, len1);
            var ptr3 = ret[0];
            var len3 = ret[1];
            if (ret[3]) {
                ptr3 = 0; len3 = 0;
                throw takeObject(ret[2]);
            }
            deferred4_0 = ptr3;
            deferred4_1 = len3;
            return getStringFromWasm0(ptr3, len3);
        } finally {
            wasm.__wbindgen_free(deferred4_0, deferred4_1, 1);
        }
    }
    exports.gql_to_sparql = gql_to_sparql;

    /**
     * The named-graph IRIs of a dataset, as a JSON array.
     * @param {Uint8Array} bytes
     * @returns {string}
     */
    function graph_names(bytes) {
        let deferred3_0;
        let deferred3_1;
        try {
            const ptr0 = passArray8ToWasm0(bytes, wasm.__wbindgen_malloc);
            const len0 = WASM_VECTOR_LEN;
            const ret = wasm.graph_names(ptr0, len0);
            var ptr2 = ret[0];
            var len2 = ret[1];
            if (ret[3]) {
                ptr2 = 0; len2 = 0;
                throw takeObject(ret[2]);
            }
            deferred3_0 = ptr2;
            deferred3_1 = len2;
            return getStringFromWasm0(ptr2, len2);
        } finally {
            wasm.__wbindgen_free(deferred3_0, deferred3_1, 1);
        }
    }
    exports.graph_names = graph_names;

    /**
     * Parse the fixed-size header and report the byte ranges a *progressive*
     * client needs for the overview — the dictionary and the pyramid summary — plus
     * the (large) index range it can skip, and the metadata (Dataset Card) range.
     * JSON: `{ "dictOffset","dictLen","pyramidOffset","pyramidLen","indexOffset",
     * "indexLen","metadataOffset","metadataLen" }`.
     * The browser fetches bytes `0..HEADER_LEN`, calls this, then range-fetches only the
     * dict + pyramid — never the index. A host with its own byte reader (Node over a
     * local file, say) can use `metadataOffset`/`metadataLen` to read just the card.
     * @param {Uint8Array} head
     * @returns {string}
     */
    function header_ranges(head) {
        let deferred3_0;
        let deferred3_1;
        try {
            const ptr0 = passArray8ToWasm0(head, wasm.__wbindgen_malloc);
            const len0 = WASM_VECTOR_LEN;
            const ret = wasm.header_ranges(ptr0, len0);
            var ptr2 = ret[0];
            var len2 = ret[1];
            if (ret[3]) {
                ptr2 = 0; len2 = 0;
                throw takeObject(ret[2]);
            }
            deferred3_0 = ptr2;
            deferred3_1 = len2;
            return getStringFromWasm0(ptr2, len2);
        } finally {
            wasm.__wbindgen_free(deferred3_0, deferred3_1, 1);
        }
    }
    exports.header_ranges = header_ranges;

    /**
     * The wasm linear memory's current size in bytes — the engine's high-water
     * mark, since wasm memory grows but never shrinks. Exposed so a host can
     * *measure* the streaming-dump memory claim instead of trusting it: sample it
     * before and after a full [`QuadCursor`] drain and the growth stays flat
     * however many quads went by, where materializing them all does not.
     * @returns {number}
     */
    function heap_bytes() {
        const ret = wasm.heap_bytes();
        return ret;
    }
    exports.heap_bytes = heap_bytes;

    /**
     * Header summary as JSON: `{ "quads": N, "terms": N, "pyramidLevels": N }`.
     * @param {Uint8Array} bytes
     * @returns {string}
     */
    function info(bytes) {
        let deferred3_0;
        let deferred3_1;
        try {
            const ptr0 = passArray8ToWasm0(bytes, wasm.__wbindgen_malloc);
            const len0 = WASM_VECTOR_LEN;
            const ret = wasm.info(ptr0, len0);
            var ptr2 = ret[0];
            var len2 = ret[1];
            if (ret[3]) {
                ptr2 = 0; len2 = 0;
                throw takeObject(ret[2]);
            }
            deferred3_0 = ptr2;
            deferred3_1 = len2;
            return getStringFromWasm0(ptr2, len2);
        } finally {
            wasm.__wbindgen_free(deferred3_0, deferred3_1, 1);
        }
    }
    exports.info = info;

    /**
     * The memory budget files are opened with, in MiB (0 = no cap): see
     * [`set_memory_budget_mb`].
     * @returns {number}
     */
    function memory_budget_mb() {
        const ret = wasm.memory_budget_mb();
        return ret >>> 0;
    }
    exports.memory_budget_mb = memory_budget_mb;

    /**
     * Prefix-search the label index of an embedded `.rete` image: the subjects whose
     * label starts with `prefix` (case-insensitive), as `[{"label":…,"subject":…}]`,
     * capped at `limit`. Answers from the LABEL_INDEX section, else from an older
     * file's pyramid-meta label block, with no literal scan. Empty array without one.
     * @param {Uint8Array} bytes
     * @param {string} prefix
     * @param {number} limit
     * @returns {string}
     */
    function prefix_search(bytes, prefix, limit) {
        let deferred4_0;
        let deferred4_1;
        try {
            const ptr0 = passArray8ToWasm0(bytes, wasm.__wbindgen_malloc);
            const len0 = WASM_VECTOR_LEN;
            const ptr1 = passStringToWasm0(prefix, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            const len1 = WASM_VECTOR_LEN;
            const ret = wasm.prefix_search(ptr0, len0, ptr1, len1, limit);
            var ptr3 = ret[0];
            var len3 = ret[1];
            if (ret[3]) {
                ptr3 = 0; len3 = 0;
                throw takeObject(ret[2]);
            }
            deferred4_0 = ptr3;
            deferred4_1 = len3;
            return getStringFromWasm0(ptr3, len3);
        } finally {
            wasm.__wbindgen_free(deferred4_0, deferred4_1, 1);
        }
    }
    exports.prefix_search = prefix_search;

    /**
     * Answer a conservative subset of SPARQL exactly from the pyramid summary,
     * without opening the triple index. Unsupported query shapes return an error
     * instead of silently falling back to a full scan.
     * @param {Uint8Array} bytes
     * @param {string} query
     * @returns {string}
     */
    function progressive_query(bytes, query) {
        let deferred4_0;
        let deferred4_1;
        try {
            const ptr0 = passArray8ToWasm0(bytes, wasm.__wbindgen_malloc);
            const len0 = WASM_VECTOR_LEN;
            const ptr1 = passStringToWasm0(query, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            const len1 = WASM_VECTOR_LEN;
            const ret = wasm.progressive_query(ptr0, len0, ptr1, len1);
            var ptr3 = ret[0];
            var len3 = ret[1];
            if (ret[3]) {
                ptr3 = 0; len3 = 0;
                throw takeObject(ret[2]);
            }
            deferred4_0 = ptr3;
            deferred4_1 = len3;
            return getStringFromWasm0(ptr3, len3);
        } finally {
            wasm.__wbindgen_free(deferred4_0, deferred4_1, 1);
        }
    }
    exports.progressive_query = progressive_query;

    /**
     * The full community pyramid as a tree — the "cluster of clusters" view.
     * Per dendrogram round (index 0 = finest, last = coarsest), every community
     * with its member-node count, triple count (triples whose subject belongs to
     * it), and its parent community at the next-coarser round (`null` at the
     * top). JSON:
     * `{ "rounds": N, "levels": [ [ { "id", "nodes", "triples", "parent" } ] ] }`.
     * @param {Uint8Array} bytes
     * @returns {string}
     */
    function pyramid_tree(bytes) {
        let deferred3_0;
        let deferred3_1;
        try {
            const ptr0 = passArray8ToWasm0(bytes, wasm.__wbindgen_malloc);
            const len0 = WASM_VECTOR_LEN;
            const ret = wasm.pyramid_tree(ptr0, len0);
            var ptr2 = ret[0];
            var len2 = ret[1];
            if (ret[3]) {
                ptr2 = 0; len2 = 0;
                throw takeObject(ret[2]);
            }
            deferred3_0 = ptr2;
            deferred3_1 = len2;
            return getStringFromWasm0(ptr2, len2);
        } finally {
            wasm.__wbindgen_free(deferred3_0, deferred3_1, 1);
        }
    }
    exports.pyramid_tree = pyramid_tree;

    /**
     * Run any SPARQL form (SELECT / ASK / CONSTRUCT / DESCRIBE) and serialize the
     * result for the playground. Returns a JSON string the page parses; a `"kind"`
     * field (`"select"|"ask"|"construct"`) tells the UI how to render it.
     *
     * `format` controls the construct serialization and the select fallback:
     * - SELECT → `{ "kind":"select", "vars":[...], "rows":[ {var:value,...} ] }`
     *   (`format` is ignored for SELECT — the table view is always available).
     * - ASK → `{ "kind":"ask", "boolean": true|false }`.
     * - CONSTRUCT/DESCRIBE →
     *   - `format=="ttl"`    → `{ "kind":"construct", "format":"ttl",    "text": "<turtle>" }`
     *   - `format=="jsonld"` → `{ "kind":"construct", "format":"jsonld", "text": "<json-ld>" }`
     *   - otherwise (`table`/`json`) → `{ "kind":"construct", "triples": [[s,p,o], ...] }`.
     * @param {Uint8Array} bytes
     * @param {string} query
     * @param {string} format
     * @returns {string}
     */
    function query(bytes, query, format) {
        let deferred5_0;
        let deferred5_1;
        try {
            const ptr0 = passArray8ToWasm0(bytes, wasm.__wbindgen_malloc);
            const len0 = WASM_VECTOR_LEN;
            const ptr1 = passStringToWasm0(query, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            const len1 = WASM_VECTOR_LEN;
            const ptr2 = passStringToWasm0(format, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            const len2 = WASM_VECTOR_LEN;
            const ret = wasm.query(ptr0, len0, ptr1, len1, ptr2, len2);
            var ptr4 = ret[0];
            var len4 = ret[1];
            if (ret[3]) {
                ptr4 = 0; len4 = 0;
                throw takeObject(ret[2]);
            }
            deferred5_0 = ptr4;
            deferred5_1 = len4;
            return getStringFromWasm0(ptr4, len4);
        } finally {
            wasm.__wbindgen_free(deferred5_0, deferred5_1, 1);
        }
    }
    exports.query = query;

    /**
     * Evaluate a SELECT with the **community-split strategy**: every basic graph
     * pattern is decomposed into subject stars, each star is evaluated per
     * pyramid community (the members pushed in as a VALUES binding), and the
     * stars are recombined with global hash joins — so multi-hop joins work and
     * cross-community solutions survive. FILTER / UNION / OPTIONAL / MINUS
     * recurse; paths and GRAPH blocks evaluate globally inside the split; GROUP
     * BY / ORDER BY / LIMIT / DISTINCT run once on the merged rows. Answers are
     * identical to [`query`]'s. Refused only when nothing in the query can
     * split (no BGP with a variable subject) or for FROM / FROM NAMED. JSON:
     * the SELECT envelope plus `"communities": [{ "community", "subjects",
     * "rows" }, …]` (rows contributed per community across all split stars).
     * @param {Uint8Array} bytes
     * @param {string} query
     * @param {number | null} [round]
     * @returns {string}
     */
    function query_communities(bytes, query, round) {
        let deferred4_0;
        let deferred4_1;
        try {
            const ptr0 = passArray8ToWasm0(bytes, wasm.__wbindgen_malloc);
            const len0 = WASM_VECTOR_LEN;
            const ptr1 = passStringToWasm0(query, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            const len1 = WASM_VECTOR_LEN;
            const ret = wasm.query_communities(ptr0, len0, ptr1, len1, isLikeNone(round) ? Number.MAX_SAFE_INTEGER : (round) >>> 0);
            var ptr3 = ret[0];
            var len3 = ret[1];
            if (ret[3]) {
                ptr3 = 0; len3 = 0;
                throw takeObject(ret[2]);
            }
            deferred4_0 = ptr3;
            deferred4_1 = len3;
            return getStringFromWasm0(ptr3, len3);
        } finally {
            wasm.__wbindgen_free(deferred4_0, deferred4_1, 1);
        }
    }
    exports.query_communities = query_communities;

    /**
     * Run a SPARQL SELECT; returns a JSON array of solution objects
     * (`{ "var": "value", ... }`).
     * @param {Uint8Array} bytes
     * @param {string} query
     * @returns {string}
     */
    function query_sparql(bytes, query) {
        let deferred4_0;
        let deferred4_1;
        try {
            const ptr0 = passArray8ToWasm0(bytes, wasm.__wbindgen_malloc);
            const len0 = WASM_VECTOR_LEN;
            const ptr1 = passStringToWasm0(query, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            const len1 = WASM_VECTOR_LEN;
            const ret = wasm.query_sparql(ptr0, len0, ptr1, len1);
            var ptr3 = ret[0];
            var len3 = ret[1];
            if (ret[3]) {
                ptr3 = 0; len3 = 0;
                throw takeObject(ret[2]);
            }
            deferred4_0 = ptr3;
            deferred4_1 = len3;
            return getStringFromWasm0(ptr3, len3);
        } finally {
            wasm.__wbindgen_free(deferred4_0, deferred4_1, 1);
        }
    }
    exports.query_sparql = query_sparql;

    /**
     * Evaluate a triple pattern; `null`/`undefined` positions are wildcards.
     * Returns a JSON array of `[subject, predicate, object]` triples.
     * @param {Uint8Array} bytes
     * @param {string | null} [subject]
     * @param {string | null} [predicate]
     * @param {string | null} [object]
     * @returns {string}
     */
    function query_triples(bytes, subject, predicate, object) {
        let deferred6_0;
        let deferred6_1;
        try {
            const ptr0 = passArray8ToWasm0(bytes, wasm.__wbindgen_malloc);
            const len0 = WASM_VECTOR_LEN;
            var ptr1 = isLikeNone(subject) ? 0 : passStringToWasm0(subject, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            var len1 = WASM_VECTOR_LEN;
            var ptr2 = isLikeNone(predicate) ? 0 : passStringToWasm0(predicate, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            var len2 = WASM_VECTOR_LEN;
            var ptr3 = isLikeNone(object) ? 0 : passStringToWasm0(object, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            var len3 = WASM_VECTOR_LEN;
            const ret = wasm.query_triples(ptr0, len0, ptr1, len1, ptr2, len2, ptr3, len3);
            var ptr5 = ret[0];
            var len5 = ret[1];
            if (ret[3]) {
                ptr5 = 0; len5 = 0;
                throw takeObject(ret[2]);
            }
            deferred6_0 = ptr5;
            deferred6_1 = len5;
            return getStringFromWasm0(ptr5, len5);
        } finally {
            wasm.__wbindgen_free(deferred6_0, deferred6_1, 1);
        }
    }
    exports.query_triples = query_triples;

    /**
     * Multi-source transitive reachability over one relation, run **serially**
     * (the browser engine is single-threaded — the native CLI's
     * `rete reach --parallel` fans one task per seed). For each seed, the set of
     * nodes it transitively reaches; with `reverse`, the set that reaches it
     * (impact analysis).
     *
     * - `predicate` — the relation IRI token, e.g. `<http://ex/dependsOn>`.
     * - `seeds` — a JSON array of seed IRI tokens (e.g. `["<http://ex/app>"]`); a
     *   bare single IRI string is also accepted.
     * - `reverse` — traverse edges backward ("who reaches the seed?").
     *
     * Returns a JSON array, one entry per seed in input order:
     * `[{ "seed":"<iri>", "reached":["<iri>",...], "count":N }, ...]`.
     * A seed not present in the graph yields `{ "seed":"...", "error":"not in graph" }`
     * instead of failing the whole call.
     * @param {Uint8Array} bytes
     * @param {string} predicate
     * @param {string} seeds
     * @param {boolean} reverse
     * @returns {string}
     */
    function reach(bytes, predicate, seeds, reverse) {
        let deferred5_0;
        let deferred5_1;
        try {
            const ptr0 = passArray8ToWasm0(bytes, wasm.__wbindgen_malloc);
            const len0 = WASM_VECTOR_LEN;
            const ptr1 = passStringToWasm0(predicate, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            const len1 = WASM_VECTOR_LEN;
            const ptr2 = passStringToWasm0(seeds, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            const len2 = WASM_VECTOR_LEN;
            const ret = wasm.reach(ptr0, len0, ptr1, len1, ptr2, len2, reverse);
            var ptr4 = ret[0];
            var len4 = ret[1];
            if (ret[3]) {
                ptr4 = 0; len4 = 0;
                throw takeObject(ret[2]);
            }
            deferred5_0 = ptr4;
            deferred5_1 = len4;
            return getStringFromWasm0(ptr4, len4);
        } finally {
            wasm.__wbindgen_free(deferred5_0, deferred5_1, 1);
        }
    }
    exports.reach = reach;

    /**
     * Multi-source reachability over a **remote** `.rete` URL (lazy HTTP range
     * reads): builds adjacency for `predicate` by faulting only that predicate's
     * tiles, then BFS from each seed. Worker-only (synchronous XHR).
     * @param {string} url
     * @param {string} predicate
     * @param {string} seeds
     * @param {boolean} reverse
     * @returns {string}
     */
    function reach_url(url, predicate, seeds, reverse) {
        let deferred5_0;
        let deferred5_1;
        try {
            const ptr0 = passStringToWasm0(url, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            const len0 = WASM_VECTOR_LEN;
            const ptr1 = passStringToWasm0(predicate, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            const len1 = WASM_VECTOR_LEN;
            const ptr2 = passStringToWasm0(seeds, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            const len2 = WASM_VECTOR_LEN;
            const ret = wasm.reach_url(ptr0, len0, ptr1, len1, ptr2, len2, reverse);
            var ptr4 = ret[0];
            var len4 = ret[1];
            if (ret[3]) {
                ptr4 = 0; len4 = 0;
                throw takeObject(ret[2]);
            }
            deferred5_0 = ptr4;
            deferred5_1 = len4;
            return getStringFromWasm0(ptr4, len4);
        } finally {
            wasm.__wbindgen_free(deferred5_0, deferred5_1, 1);
        }
    }
    exports.reach_url = reach_url;

    /**
     * Run the OWL RL / RDFS reasoner over an **in-memory** `.rete` and report the
     * inferred-triple count plus any incoherent points (logical contradictions).
     * `graph` selects a named graph; the default graph is used when omitted. This is
     * the complete (Tier-2) check — it materializes the whole graph. Returns the
     * `reasoning_json` envelope (no `remote` block).
     * @param {Uint8Array} bytes
     * @param {string | null} [graph]
     * @returns {string}
     */
    function reason(bytes, graph) {
        let deferred4_0;
        let deferred4_1;
        try {
            const ptr0 = passArray8ToWasm0(bytes, wasm.__wbindgen_malloc);
            const len0 = WASM_VECTOR_LEN;
            var ptr1 = isLikeNone(graph) ? 0 : passStringToWasm0(graph, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            var len1 = WASM_VECTOR_LEN;
            const ret = wasm.reason(ptr0, len0, ptr1, len1);
            var ptr3 = ret[0];
            var len3 = ret[1];
            if (ret[3]) {
                ptr3 = 0; len3 = 0;
                throw takeObject(ret[2]);
            }
            deferred4_0 = ptr3;
            deferred4_1 = len3;
            return getStringFromWasm0(ptr3, len3);
        } finally {
            wasm.__wbindgen_free(deferred4_0, deferred4_1, 1);
        }
    }
    exports.reason = reason;

    /**
     * **Selective (Tier-1) coherence check** over a remote `.rete`: evaluate a
     * CONSTRUCT (touching only the tiles its constant-predicate patterns need), then
     * reason over just that subgraph. Pass [`COHERENCE_CONSTRUCT`] for the standard
     * class/equality coherence slice, or a custom CONSTRUCT to scope the check
     * further. Unlike [`reason_url`] (which materializes the whole graph), this
     * fetches only the slice the CONSTRUCT selects. Worker-only (synchronous XHR).
     * @param {string} url
     * @param {string} construct
     * @returns {string}
     */
    function reason_construct_url(url, construct) {
        let deferred4_0;
        let deferred4_1;
        try {
            const ptr0 = passStringToWasm0(url, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            const len0 = WASM_VECTOR_LEN;
            const ptr1 = passStringToWasm0(construct, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            const len1 = WASM_VECTOR_LEN;
            const ret = wasm.reason_construct_url(ptr0, len0, ptr1, len1);
            var ptr3 = ret[0];
            var len3 = ret[1];
            if (ret[3]) {
                ptr3 = 0; len3 = 0;
                throw takeObject(ret[2]);
            }
            deferred4_0 = ptr3;
            deferred4_1 = len3;
            return getStringFromWasm0(ptr3, len3);
        } finally {
            wasm.__wbindgen_free(deferred4_0, deferred4_1, 1);
        }
    }
    exports.reason_construct_url = reason_construct_url;

    /**
     * Run the reasoner over a **remote** `.rete` URL — the complete (Tier-2) check.
     * It materializes the whole graph, so this faults in the dataset's chunks/tiles
     * as it reads (≈ the whole file); use [`reason_construct_url`] for the cheaper
     * selective check. Worker-only (synchronous XHR). A failed range fetch mid-read
     * is an error, never a silently-incomplete (and thus possibly false "coherent")
     * result. JSON adds `"remote": { fileLength, bytes, requests }`.
     * @param {string} url
     * @param {string | null} [graph]
     * @returns {string}
     */
    function reason_url(url, graph) {
        let deferred4_0;
        let deferred4_1;
        try {
            const ptr0 = passStringToWasm0(url, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            const len0 = WASM_VECTOR_LEN;
            var ptr1 = isLikeNone(graph) ? 0 : passStringToWasm0(graph, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            var len1 = WASM_VECTOR_LEN;
            const ret = wasm.reason_url(ptr0, len0, ptr1, len1);
            var ptr3 = ret[0];
            var len3 = ret[1];
            if (ret[3]) {
                ptr3 = 0; len3 = 0;
                throw takeObject(ret[2]);
            }
            deferred4_0 = ptr3;
            deferred4_1 = len3;
            return getStringFromWasm0(ptr3, len3);
        } finally {
            wasm.__wbindgen_free(deferred4_0, deferred4_1, 1);
        }
    }
    exports.reason_url = reason_url;

    /**
     * Register a local `File`/`Blob` under a `rete-local:…` URL, so every `*_url`
     * entry point can range-read it.
     *
     * **Worker-only** (the read uses `FileReaderSync`), and the caller mints the
     * URL: a worker can be torn down and rebuilt — the playground does that on a
     * wasm trap, an engine switch, or a phone memory reclaim — and the page must be
     * able to re-register the same file under the same URL so a resident session
     * key stays stable. Re-registering an existing URL replaces the blob.
     * @param {string} url
     * @param {Blob} blob
     */
    function register_local_file(url, blob) {
        try {
            const ptr0 = passStringToWasm0(url, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            const len0 = WASM_VECTOR_LEN;
            const ret = wasm.register_local_file(ptr0, len0, addBorrowedObject(blob));
            if (ret[1]) {
                throw takeObject(ret[0]);
            }
        } finally {
            heap[stack_pointer++] = undefined;
        }
    }
    exports.register_local_file = register_local_file;

    /**
     * Does this Turtle/TriG text use `<< s p o >>` with no `VERSION` directive? Under
     * the default RDF 1.2 surface that is read as a reifier, which is not what an
     * RDF-star author meant. A host that did not choose a surface should show
     * [`reifier_notice_text`] when this is true.
     * @param {string} text
     * @returns {boolean}
     */
    function reifier_notice(text) {
        const ptr0 = passStringToWasm0(text, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.reifier_notice(ptr0, len0);
        return ret !== 0;
    }
    exports.reifier_notice = reifier_notice;

    /**
     * The sentence to show when [`reifier_notice`] is true; the caller finishes it
     * with its own spelling of the opt-out (`quotedTripleSyntax: "rdf-star"`).
     * @returns {string}
     */
    function reifier_notice_text() {
        let deferred1_0;
        let deferred1_1;
        try {
            const ret = wasm.reifier_notice_text();
            deferred1_0 = ret[0];
            deferred1_1 = ret[1];
            return getStringFromWasm0(ret[0], ret[1]);
        } finally {
            wasm.__wbindgen_free(deferred1_0, deferred1_1, 1);
        }
    }
    exports.reifier_notice_text = reifier_notice_text;

    /**
     * The ontology profile (the semantic coarse graph), as JSON:
     * `{ "classes": [["<iri>", count], ...],
     *    "relations": [["sClass","pred","oClass", count], ...] }`.
     * The "overview first" payload — render it before fetching any detail.
     * @param {Uint8Array} bytes
     * @returns {string}
     */
    function schema(bytes) {
        let deferred3_0;
        let deferred3_1;
        try {
            const ptr0 = passArray8ToWasm0(bytes, wasm.__wbindgen_malloc);
            const len0 = WASM_VECTOR_LEN;
            const ret = wasm.schema(ptr0, len0);
            var ptr2 = ret[0];
            var len2 = ret[1];
            if (ret[3]) {
                ptr2 = 0; len2 = 0;
                throw takeObject(ret[2]);
            }
            deferred3_0 = ptr2;
            deferred3_1 = len2;
            return getStringFromWasm0(ptr2, len2);
        } finally {
            wasm.__wbindgen_free(deferred3_0, deferred3_1, 1);
        }
    }
    exports.schema = schema;

    /**
     * Read the **baked** schema pyramid (classes + class-level relations) straight
     * from the file's schema block via a slice reader — no triple scan. The
     * in-memory twin of [`schema_url`]: a cached big graph gets its schema from a
     * few KB of the buffer instead of dumping every triple (seconds on a 150 MB
     * file). Errors when the file carries no schema pyramid, so callers fall back
     * to the scanning [`schema`].
     * @param {Uint8Array} bytes
     * @returns {string}
     */
    function schema_packed(bytes) {
        let deferred3_0;
        let deferred3_1;
        try {
            const ptr0 = passArray8ToWasm0(bytes, wasm.__wbindgen_malloc);
            const len0 = WASM_VECTOR_LEN;
            const ret = wasm.schema_packed(ptr0, len0);
            var ptr2 = ret[0];
            var len2 = ret[1];
            if (ret[3]) {
                ptr2 = 0; len2 = 0;
                throw takeObject(ret[2]);
            }
            deferred3_0 = ptr2;
            deferred3_1 = len2;
            return getStringFromWasm0(ptr2, len2);
        } finally {
            wasm.__wbindgen_free(deferred3_0, deferred3_1, 1);
        }
    }
    exports.schema_packed = schema_packed;

    /**
     * The schema summary (classes + relations) read from the schema pyramid over
     * HTTP range — a Schema view of a remote graph without downloading it.
     * Worker-only (synchronous XHR). JSON:
     * `{ "kind":"schema", "classes":[[iri,count]], "relations":[[s,p,o,count]], "remote":{…} }`.
     * @param {string} url
     * @returns {string}
     */
    function schema_url(url) {
        let deferred3_0;
        let deferred3_1;
        try {
            const ptr0 = passStringToWasm0(url, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            const len0 = WASM_VECTOR_LEN;
            const ret = wasm.schema_url(ptr0, len0);
            var ptr2 = ret[0];
            var len2 = ret[1];
            if (ret[3]) {
                ptr2 = 0; len2 = 0;
                throw takeObject(ret[2]);
            }
            deferred3_0 = ptr2;
            deferred3_1 = len2;
            return getStringFromWasm0(ptr2, len2);
        } finally {
            wasm.__wbindgen_free(deferred3_0, deferred3_1, 1);
        }
    }
    exports.schema_url = schema_url;

    /**
     * Set the memory budget of every remote (lazily read) file opened from now
     * on, in MiB. It caps the caches of decoded dictionary chunks, decoded index
     * tiles and raw file blocks; what is evicted is read again when a query
     * touches it, so the budget trades speed for memory and never changes an
     * answer. `0` removes the cap. The default is 1024.
     *
     * A wasm32 heap ends at 4 GiB and never shrinks. Without a cap a query over
     * ten million rows of a 2.5 GB file kept 2.3 GB of decoded chunks and tiles,
     * the next one added 1.7 GB of its own, and the engine trapped
     * (`unreachable`) at the ceiling. The cap does not cover a query's own
     * working state (a hash join's build side, `GROUP BY` groups).
     * @param {number} mb
     */
    function set_memory_budget_mb(mb) {
        wasm.set_memory_budget_mb(mb);
    }
    exports.set_memory_budget_mb = set_memory_budget_mb;

    /**
     * Validate a `.rete` graph against SHACL Core shapes written in Turtle.
     *
     * The default graph is validated unless `graph` names a dataset graph IRI.
     * `format` is one of:
     * - `"json"`: structured validation report from rete-core
     * - `"ttl"`: Turtle validation report
     * - anything else: compact text report
     *
     * A non-conformant graph returns a report; it is not a JS exception. Exceptions
     * are reserved for parse/open errors.
     * @param {Uint8Array} bytes
     * @param {string} shapes_turtle
     * @param {string | null | undefined} graph
     * @param {string} format
     * @returns {string}
     */
    function shacl(bytes, shapes_turtle, graph, format) {
        let deferred6_0;
        let deferred6_1;
        try {
            const ptr0 = passArray8ToWasm0(bytes, wasm.__wbindgen_malloc);
            const len0 = WASM_VECTOR_LEN;
            const ptr1 = passStringToWasm0(shapes_turtle, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            const len1 = WASM_VECTOR_LEN;
            var ptr2 = isLikeNone(graph) ? 0 : passStringToWasm0(graph, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            var len2 = WASM_VECTOR_LEN;
            const ptr3 = passStringToWasm0(format, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            const len3 = WASM_VECTOR_LEN;
            const ret = wasm.shacl(ptr0, len0, ptr1, len1, ptr2, len2, ptr3, len3);
            var ptr5 = ret[0];
            var len5 = ret[1];
            if (ret[3]) {
                ptr5 = 0; len5 = 0;
                throw takeObject(ret[2]);
            }
            deferred6_0 = ptr5;
            deferred6_1 = len5;
            return getStringFromWasm0(ptr5, len5);
        } finally {
            wasm.__wbindgen_free(deferred6_0, deferred6_1, 1);
        }
    }
    exports.shacl = shacl;

    /**
     * **Chain a SPARQL subset, then SHACL over it.** Evaluates a `CONSTRUCT` over
     * the remote `.rete` (touching only the tiles its patterns need), then validates
     * the resulting subgraph against the Turtle `shapes`. Where [`shacl_url`] selects
     * by *shape target* (validate every Person…), this selects by an explicit
     * `CONSTRUCT` — "validate just the slice this query carves out, in place".
     * Worker-only (synchronous XHR).
     * @param {string} url
     * @param {string} construct
     * @param {string} shapes_turtle
     * @param {string} format
     * @returns {string}
     */
    function shacl_construct_url(url, construct, shapes_turtle, format) {
        let deferred6_0;
        let deferred6_1;
        try {
            const ptr0 = passStringToWasm0(url, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            const len0 = WASM_VECTOR_LEN;
            const ptr1 = passStringToWasm0(construct, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            const len1 = WASM_VECTOR_LEN;
            const ptr2 = passStringToWasm0(shapes_turtle, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            const len2 = WASM_VECTOR_LEN;
            const ptr3 = passStringToWasm0(format, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            const len3 = WASM_VECTOR_LEN;
            const ret = wasm.shacl_construct_url(ptr0, len0, ptr1, len1, ptr2, len2, ptr3, len3);
            var ptr5 = ret[0];
            var len5 = ret[1];
            if (ret[3]) {
                ptr5 = 0; len5 = 0;
                throw takeObject(ret[2]);
            }
            deferred6_0 = ptr5;
            deferred6_1 = len5;
            return getStringFromWasm0(ptr5, len5);
        } finally {
            wasm.__wbindgen_free(deferred6_0, deferred6_1, 1);
        }
    }
    exports.shacl_construct_url = shacl_construct_url;

    /**
     * Validate a **remote** `.rete` graph (lazy HTTP range reads) against SHACL
     * Core shapes written in Turtle. Validating the **default** graph routes every
     * lookup as a range read ([`ReteGraph`]), so a targeted shape faults only the
     * tiles holding its targets — not the whole graph. A named graph (`graph`) still
     * materializes (the routed view is default-graph only). Worker-only (sync XHR).
     * @param {string} url
     * @param {string} shapes_turtle
     * @param {string | null | undefined} graph
     * @param {string} format
     * @returns {string}
     */
    function shacl_url(url, shapes_turtle, graph, format) {
        let deferred6_0;
        let deferred6_1;
        try {
            const ptr0 = passStringToWasm0(url, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            const len0 = WASM_VECTOR_LEN;
            const ptr1 = passStringToWasm0(shapes_turtle, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            const len1 = WASM_VECTOR_LEN;
            var ptr2 = isLikeNone(graph) ? 0 : passStringToWasm0(graph, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            var len2 = WASM_VECTOR_LEN;
            const ptr3 = passStringToWasm0(format, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            const len3 = WASM_VECTOR_LEN;
            const ret = wasm.shacl_url(ptr0, len0, ptr1, len1, ptr2, len2, ptr3, len3);
            var ptr5 = ret[0];
            var len5 = ret[1];
            if (ret[3]) {
                ptr5 = 0; len5 = 0;
                throw takeObject(ret[2]);
            }
            deferred6_0 = ptr5;
            deferred6_1 = len5;
            return getStringFromWasm0(ptr5, len5);
        } finally {
            wasm.__wbindgen_free(deferred6_0, deferred6_1, 1);
        }
    }
    exports.shacl_url = shacl_url;

    /**
     * @param {string} url
     * @param {string} query
     * @param {string} format
     * @returns {string}
     */
    function sparql_url(url, query, format) {
        let deferred5_0;
        let deferred5_1;
        try {
            const ptr0 = passStringToWasm0(url, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            const len0 = WASM_VECTOR_LEN;
            const ptr1 = passStringToWasm0(query, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            const len1 = WASM_VECTOR_LEN;
            const ptr2 = passStringToWasm0(format, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            const len2 = WASM_VECTOR_LEN;
            const ret = wasm.sparql_url(ptr0, len0, ptr1, len1, ptr2, len2);
            var ptr4 = ret[0];
            var len4 = ret[1];
            if (ret[3]) {
                ptr4 = 0; len4 = 0;
                throw takeObject(ret[2]);
            }
            deferred5_0 = ptr4;
            deferred5_1 = len4;
            return getStringFromWasm0(ptr4, len4);
        } finally {
            wasm.__wbindgen_free(deferred5_0, deferred5_1, 1);
        }
    }
    exports.sparql_url = sparql_url;

    /**
     * Build the coarse-graph overview from a buffer in which only the header,
     * dictionary, and pyramid-summary ranges are populated — the index region may be
     * absent (zero-filled), because the summary path provably never reads it (see
     * the `ranged` test in rete-core). Returns JSON:
     * `{ "round", "communities", "predicateTotals": [["<iri>", count], ...] }`.
     * This is the "overview first, drill down later" payload, fetched in ~3 ranges.
     * @param {Uint8Array} bytes
     * @returns {string}
     */
    function summary_overview(bytes) {
        let deferred3_0;
        let deferred3_1;
        try {
            const ptr0 = passArray8ToWasm0(bytes, wasm.__wbindgen_malloc);
            const len0 = WASM_VECTOR_LEN;
            const ret = wasm.summary_overview(ptr0, len0);
            var ptr2 = ret[0];
            var len2 = ret[1];
            if (ret[3]) {
                ptr2 = 0; len2 = 0;
                throw takeObject(ret[2]);
            }
            deferred3_0 = ptr2;
            deferred3_1 = len2;
            return getStringFromWasm0(ptr2, len2);
        } finally {
            wasm.__wbindgen_free(deferred3_0, deferred3_1, 1);
        }
    }
    exports.summary_overview = summary_overview;

    /**
     * Full-text (word/CONTAINS) search over an embedded `.rete` image: the subjects
     * whose literals contain **every** word in `words` (whole-word, case-insensitive
     * — AND), optionally also a word starting with `contains_prefix`, as
     * `[{"subject":…}]`, capped at `limit`. Answers from the TEXT_INDEX section.
     * Empty array when the file has none (`build --text-index`).
     * @param {Uint8Array} bytes
     * @param {string[]} words
     * @param {string | null | undefined} contains_prefix
     * @param {number} limit
     * @returns {string}
     */
    function text_search(bytes, words, contains_prefix, limit) {
        let deferred5_0;
        let deferred5_1;
        try {
            const ptr0 = passArray8ToWasm0(bytes, wasm.__wbindgen_malloc);
            const len0 = WASM_VECTOR_LEN;
            const ptr1 = passArrayJsValueToWasm0(words, wasm.__wbindgen_malloc);
            const len1 = WASM_VECTOR_LEN;
            var ptr2 = isLikeNone(contains_prefix) ? 0 : passStringToWasm0(contains_prefix, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            var len2 = WASM_VECTOR_LEN;
            const ret = wasm.text_search(ptr0, len0, ptr1, len1, ptr2, len2, limit);
            var ptr4 = ret[0];
            var len4 = ret[1];
            if (ret[3]) {
                ptr4 = 0; len4 = 0;
                throw takeObject(ret[2]);
            }
            deferred5_0 = ptr4;
            deferred5_1 = len4;
            return getStringFromWasm0(ptr4, len4);
        } finally {
            wasm.__wbindgen_free(deferred5_0, deferred5_1, 1);
        }
    }
    exports.text_search = text_search;

    /**
     * Check a curated card document without building anything — so an editor can
     * report the **exact** error `rete build --card-file` would report, while the
     * author is still typing. Returns the empty string when the document is
     * valid, otherwise the error message.
     *
     * Deliberately not a boolean: the wording is the useful part (a free-text
     * `theme` is told to use `keywords`; a stray top-level key is told about the
     * `extra` bag), and duplicating that wording in JavaScript is exactly how the
     * two writers would drift apart again.
     * @param {string} card_json
     * @returns {string}
     */
    function validate_card(card_json) {
        let deferred2_0;
        let deferred2_1;
        try {
            const ptr0 = passStringToWasm0(card_json, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            const len0 = WASM_VECTOR_LEN;
            const ret = wasm.validate_card(ptr0, len0);
            deferred2_0 = ret[0];
            deferred2_1 = ret[1];
            return getStringFromWasm0(ret[0], ret[1]);
        } finally {
            wasm.__wbindgen_free(deferred2_0, deferred2_1, 1);
        }
    }
    exports.validate_card = validate_card;

    /**
     * Explain why each triple-pattern match is present in the `.rete` file.
     *
     * `null`/`undefined` positions are wildcards. The JSON uses browser-facing
     * camelCase fields:
     * `{ "pattern", "resultCount", "results": [{ "terms", "ids", "provenance" }] }`.
     * @param {Uint8Array} bytes
     * @param {string | null} [subject]
     * @param {string | null} [predicate]
     * @param {string | null} [object]
     * @returns {string}
     */
    function why_triples(bytes, subject, predicate, object) {
        let deferred6_0;
        let deferred6_1;
        try {
            const ptr0 = passArray8ToWasm0(bytes, wasm.__wbindgen_malloc);
            const len0 = WASM_VECTOR_LEN;
            var ptr1 = isLikeNone(subject) ? 0 : passStringToWasm0(subject, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            var len1 = WASM_VECTOR_LEN;
            var ptr2 = isLikeNone(predicate) ? 0 : passStringToWasm0(predicate, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            var len2 = WASM_VECTOR_LEN;
            var ptr3 = isLikeNone(object) ? 0 : passStringToWasm0(object, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            var len3 = WASM_VECTOR_LEN;
            const ret = wasm.why_triples(ptr0, len0, ptr1, len1, ptr2, len2, ptr3, len3);
            var ptr5 = ret[0];
            var len5 = ret[1];
            if (ret[3]) {
                ptr5 = 0; len5 = 0;
                throw takeObject(ret[2]);
            }
            deferred6_0 = ptr5;
            deferred6_1 = len5;
            return getStringFromWasm0(ptr5, len5);
        } finally {
            wasm.__wbindgen_free(deferred6_0, deferred6_1, 1);
        }
    }
    exports.why_triples = why_triples;

    /**
     * Triple-pattern provenance over a **remote** `.rete` URL (lazy range reads):
     * which permutation/section/byte-ranges answer the pattern. Worker-only.
     * @param {string} url
     * @param {string | null} [subject]
     * @param {string | null} [predicate]
     * @param {string | null} [object]
     * @returns {string}
     */
    function why_url(url, subject, predicate, object) {
        let deferred6_0;
        let deferred6_1;
        try {
            const ptr0 = passStringToWasm0(url, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            const len0 = WASM_VECTOR_LEN;
            var ptr1 = isLikeNone(subject) ? 0 : passStringToWasm0(subject, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            var len1 = WASM_VECTOR_LEN;
            var ptr2 = isLikeNone(predicate) ? 0 : passStringToWasm0(predicate, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            var len2 = WASM_VECTOR_LEN;
            var ptr3 = isLikeNone(object) ? 0 : passStringToWasm0(object, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            var len3 = WASM_VECTOR_LEN;
            const ret = wasm.why_url(ptr0, len0, ptr1, len1, ptr2, len2, ptr3, len3);
            var ptr5 = ret[0];
            var len5 = ret[1];
            if (ret[3]) {
                ptr5 = 0; len5 = 0;
                throw takeObject(ret[2]);
            }
            deferred6_0 = ptr5;
            deferred6_1 = len5;
            return getStringFromWasm0(ptr5, len5);
        } finally {
            wasm.__wbindgen_free(deferred6_0, deferred6_1, 1);
        }
    }
    exports.why_url = why_url;
    
        // ---- injected: Asyncify env imports + driver (replaces require("env")) ----
        let __reteAD = 0, __retePending = null, __reteSleeping = false, __reteRes = 0;
        function __reteStack() {
          if (!__reteAD) {
            // While an unwind is in flight, a DRIVEN wasm-bindgen wrapper still
            // runs its epilogue on whatever the raw export returned — garbage —
            // and takeObject()/getStringFromWasm0()/__wbindgen_free() on garbage
            // corrupt the object heap and the allocator. That is the
            // "null function or function signature mismatch" family: every
            // suspend is one roll of the corruption dice, which is why multi-GB
            // files (dozens–hundreds of suspends per query) died where small
            // ones survived. Guard every public raw export: when a call ends in
            // the UNWINDING state, hand the wrapper a harmless [0,0,0,0] tuple
            // instead (ptr 0 / len 0 / no error — the exact shape wbindgen's own
            // throw path already frees safely); the drive loop discards that
            // pass's value and calls again after the rewind. `instance.exports`
            // is frozen, so rebind the closure's `wasm` to a patchable clone.
            wasm = Object.assign(Object.create(null), wasm);
            for (const k of Object.keys(wasm)) {
              if (typeof wasm[k] !== "function" || k.indexOf("__") === 0 || k.indexOf("asyncify_") === 0) continue;
              const orig = wasm[k];
              wasm[k] = function () {
                const r = orig.apply(null, arguments);
                return wasm.asyncify_get_state() === 1 ? [0, 0, 0, 0] : r;
              };
            }
            // The allocator IS asyncify-instrumented (it can reach panic_fmt),
            // so a wrapper re-marshaling its arguments while the instance is
            // REWINDING (state 2) would make malloc's prologue consume the
            // rewind buffer as if IT were being resumed. Pause the rewind
            // around allocator calls — at state 0 they run normally.
            for (const k of ["__wbindgen_malloc", "__wbindgen_realloc"]) {
              const orig = wasm[k];
              if (!orig) continue;
              wasm[k] = function () {
                if (wasm.asyncify_get_state() === 2) {
                  wasm.asyncify_stop_rewind();
                  const r = orig.apply(null, arguments);
                  wasm.asyncify_start_rewind(__reteAD);
                  return r;
                }
                return orig.apply(null, arguments);
              };
            }
            const SIZE = 16 << 20; // 16 MiB Asyncify stack — the engine's recursive eval is deep
            __reteAD = wasm.__wbindgen_malloc(8 + SIZE, 8);
            const d = new DataView(wasm.memory.buffer);
            d.setInt32(__reteAD, __reteAD + 8, true);
            d.setInt32(__reteAD + 4, __reteAD + 8 + SIZE, true);
          }
        }
        // wasm32 pointers arrive through `i32` imports, so anything the engine
        // allocates above 2 GiB reaches JS SIGN-EXTENDED — a negative number that
        // makes `mem.set(b, ptr)` throw `RangeError: offset is out of bounds`. The
        // heap really does cross 2 GiB on a big remote scan (measured at 2050 MB on
        // wikidata-1GB), and because wasm memory never shrinks, every later read in
        // that worker fails too. `>>> 0` restores the unsigned value; every pointer
        // crossing this boundary goes through it.
        function __reteP(ptr) { return ptr >>> 0; }
        function __reteStr(ptr, len) { const p = __reteP(ptr); return new TextDecoder().decode(new Uint8Array(wasm.memory.buffer).slice(p, p + (len >>> 0))); }
        // cache:'no-store' is REQUIRED on WebKit (desktop Safari, and iOS when a user
        // forces concurrent reads): WebKit caches/coalesces concurrent same-URL Range
        // requests (this Promise.all fires many at once) and can hand back a
        // wrong-length or empty body → the engine decodes corrupt tiles → a wasm trap.
        // But no-store defeats the HTTP cache on EVERY read, so it needlessly taxes
        // Chromium/Firefox (the async default there) with cross-reload re-fetches —
        // and they handle concurrent ranges fine. So gate it to WebKit only.
        var __reteNoStore = (function () { try { var ua = (navigator.userAgent || "").toLowerCase(); return ua.indexOf("safari") >= 0 && ua.indexOf("chrome") < 0 && ua.indexOf("chromium") < 0 && ua.indexOf("android") < 0 && ua.indexOf("edg/") < 0; } catch (e) { return false; } })();
        // The whole body a range-IGNORING host sent (a 200 to a Range request),
        // per URL. Kept up to the same cap as the sync reader (WHOLE_BODY_CAP in
        // crates/rete-wasm): every later read is a slice of it.
        var __RETE_WHOLE_CAP = 256 * 1024 * 1024;
        function __reteWholeBodies() { return globalThis.__reteWhole || (globalThis.__reteWhole = new Map()); }
        function __reteKeepWhole(url, bytes) {
          if (!bytes || !bytes.length || bytes.length > __RETE_WHOLE_CAP) return null;
          __reteWholeBodies().set(url, bytes);
          // The whole file crossed the network: count it, or the byte line would
          // claim a bounded read (docs/architecture.md).
          if (typeof globalThis.reteProgress === 'function') globalThis.reteProgress(bytes.length, ['0-' + (bytes.length - 1)], 1);
          return bytes;
        }
        async function __reteDoFetch(urlPtr, urlLen, offsPtr, lensPtr, n, dstPtr) {
          const url = __reteStr(urlPtr, urlLen);
          const dv = new DataView(wasm.memory.buffer);
          const ranges = [];
          const offsB = __reteP(offsPtr), lensB = __reteP(lensPtr);
            for (let i = 0; i < n; i++) ranges.push([Number(dv.getBigUint64(offsB + i*8, true)), dv.getUint32(lensB + i*4, true)]);
          // Retry each range once after a short pause: this Promise.all fires a
          // BURST of concurrent fetches, and a single transient miss ("Failed to
          // fetch" on a flaky link, a 5xx blip) used to fail the whole query —
          // the sync XHR reader already retries, so async matches it.
          // A host that IGNORES Range answers 200 with the whole file. That body
          // is kept per URL (the length probe usually stores it first) and every
          // range becomes a slice of it, instead of each read downloading the
          // file again or the whole body being taken for the range.
          const whole = __reteWholeBodies();
          const one = ([o, l], attempt) =>
            (whole.has(url) ? Promise.resolve(whole.get(url).subarray(o, o + l)) :
            fetch(url, { headers: { Range: 'bytes=' + o + '-' + (o+l-1) }, cache: __reteNoStore ? 'no-store' : 'default' })
              .then((r) => {
                if (r.status === 200) return r.arrayBuffer().then((b) => { const u = __reteKeepWhole(url, new Uint8Array(b)); if (!u) throw new Error('Range status 200 with ' + b.byteLength + ' bytes (host must support HTTP range)'); return u.subarray(o, o + l); });
                if (r.status !== 206) throw new Error('Range status ' + r.status + ' (host must support HTTP range)');
                return r.arrayBuffer().then((b) => new Uint8Array(b));
              }))
              .catch((e) => {
                if (attempt >= 1) throw e;
                return new Promise((res) => setTimeout(res, 250)).then(() => one([o, l], attempt + 1));
              });
          const bufs = await Promise.all(ranges.map((r) => one(r, 0)));
          const mem = new Uint8Array(wasm.memory.buffer);
          let pos = __reteP(dstPtr), total = 0;
          // Each range MUST land at its fixed slot (cumulative REQUESTED length), and
          // its body MUST be exactly the requested length. A short/over response (the
          // symptom of the WebKit caching bug above) would otherwise misalign every
          // later range and crash the decoder with an inscrutable wasm trap — fail
          // loudly with a diagnosable error instead.
          for (let i = 0; i < bufs.length; i++) {
            const b = bufs[i], want = ranges[i][1];
            if (b.length !== want) throw new Error('Range length mismatch: got ' + b.length + ' of ' + want + ' bytes at offset ' + ranges[i][0] + ' (browser mishandled a concurrent HTTP Range request)');
            mem.set(b, pos); pos += want; total += want;
          }
          return total;
        }
        async function __reteDoLen(urlPtr, urlLen, outPtr) {
          const url = __reteStr(urlPtr, urlLen);
          // No HTTP length signal survives every host (issue #95): a
          // transparently-compressing host (GitHub Pages) advertises the GZIP
          // size in HEAD's Content-Length (58 MB for a 71 MB .rete) while range
          // requests address the identity bytes — and Content-Encoding is not
          // CORS-safelisted, so JS cannot even see the lie. Content-Range names
          // the true total but is HIDDEN unless the host opts in via
          // Access-Control-Expose-Headers (GitHub Pages does not). So read the
          // file's OWN first KiB — the .rete header, whose section directory
          // pins the exact length (sections are back-to-back; the file ends
          // with the 4-byte RETE footer) — and only fall back to the
          // transport's numbers when the resource is not a .rete. A 206's
          // Content-Length is NEVER believed (it is the partial body's size).
          const headerLen = (bytes) => { // max(section offset+len) + 4, or 0
            if (!bytes || bytes.length < 1024) return 0;
            if (bytes[0] !== 0x52 || bytes[1] !== 0x45 || bytes[2] !== 0x54 || bytes[3] !== 0x45) return 0; // "RETE"
            const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
            if (bytes[4] >= 0x06 && bytes[4] <= 0x08) { // 0x06 to 0x08 state their length at byte 24
              const t6 = Number(dv.getBigUint64(24, true));
              return Number.isSafeInteger(t6) ? t6 : 0;
            }
            if (bytes[4] !== 0x05) return 0; // a format this probe does not know: trust the transport
            const n = dv.getUint16(44, true);
            if (64 + n * 24 > 1024) return 0;
            let end = 1024n;
            for (let i = 0; i < n; i++) {
              const off = dv.getBigUint64(64 + i * 24 + 8, true), len = dv.getBigUint64(64 + i * 24 + 16, true);
              if (len > 0n && off + len > end) end = off + len;
            }
            const t = Number(end + 4n);
            return Number.isSafeInteger(t) ? t : 0;
          };
          // The FIRST cross-origin request to a cold object can transiently come
          // back unreadable (CORS preflight, CDN cold-start), so retry like the
          // sync reader does.
          let total = 0;
          for (let attempt = 0; attempt < 4 && !(total > 0); attempt++) {
            if (attempt) await new Promise((r) => setTimeout(r, 150 * attempt)); // 150, 300, 450 ms
            try {
              const r = await fetch(url, { headers: { Range: 'bytes=0-1023' } });
              const cr = r.status === 206 ? r.headers.get('content-range') : null;
              const crTotal = cr ? Number(cr.split('/')[1]) : 0; // NaN on "bytes a-b/*" → not > 0
              if (r.status === 206) {
                const derived = headerLen(new Uint8Array(await r.arrayBuffer()));
                if (derived > 0 && crTotal === derived) total = derived; // transport agrees — done
                else if (derived > 0) {
                  // Validate against the file itself: its last 4 bytes are the
                  // RETE footer. One extra 4-byte request, only on hosts whose
                  // headers are unusable or disagree.
                  const t = await fetch(url, { headers: { Range: 'bytes=' + (derived - 4) + '-' + (derived - 1) } });
                  // A 200 here is the whole file (ranges honoured for the head,
                  // ignored for the tail): keep it if it IS the file.
                  const tw = t.status === 200 && Number(t.headers.get('content-length') || 0) <= __RETE_WHOLE_CAP ? new Uint8Array(await t.arrayBuffer()) : null;
                  const tb = t.status === 206 ? new Uint8Array(await t.arrayBuffer()) : tw && tw.length === derived ? tw.subarray(derived - 4) : new Uint8Array(0);
                  if (tb.length === 4 && tb[0] === 0x52 && tb[1] === 0x45 && tb[2] === 0x54 && tb[3] === 0x45) { total = derived; if (tw) __reteKeepWhole(url, tw); }
                  else if (crTotal > 0) total = crTotal; // truncated .rete on an honest host
                } else if (crTotal > 0) total = crTotal; // not a .rete header — trust a visible total
              } else if (r.status === 200) {
                // Host ignored Range and is sending the whole file. Keep it (up
                // to the cap) so every read is a slice of it — the file then
                // behaves like an in-memory one. Over the cap, stop the download:
                // a positive length lets the first read fail with the clearer
                // 'Range status 200 (host must support HTTP range)' error.
                const cl = Number(r.headers.get('content-length') || 0);
                if (cl > __RETE_WHOLE_CAP) {
                  total = cl;
                  if (r.body && r.body.cancel) r.body.cancel().catch(() => {});
                } else {
                  const body = new Uint8Array(await r.arrayBuffer());
                  // A .rete body must be exactly the length its header derives;
                  // anything else is a truncated file, not the file.
                  const derived = headerLen(body);
                  const kept = (derived === 0 || derived === body.length) ? __reteKeepWhole(url, body) : null;
                  total = kept ? kept.length : 0;
                }
              }
            } catch (e) { /* retry the whole probe */ }
            if (!(total > 0)) { // last resort: HEAD's CORS-safelisted Content-Length
              try { const h = await fetch(url, { method: 'HEAD' }); if (h.ok) total = Number(h.headers.get('content-length') || 0); } catch (e) { /* retry */ }
            }
          }
          new DataView(wasm.memory.buffer).setBigUint64(__reteP(outPtr), BigInt(total > 0 ? total : 0), true);
          return total > 0 ? 1 : 0;
        }
        // A fetch that fails must RESUME the wasm (with 0), not reject the driver:
        // the suspended Rust frames hold the block cache's in-flight marks and, for
        // a SERVICE file, the lock on the opened-files table. Abandoned, they stay
        // held for the life of the instance, and the next read of those blocks
        // waits for a thread that does not exist (a panic in std's no_threads
        // Condvar/Mutex). Resumed with 0, the read returns an error (`got != total`),
        // the frames unwind and release, and the instance is fine for the next
        // query. The JS error is kept and thrown in place of the engine's generic
        // one (see __reteSerial), so the message the page classifies is the real one.
        let __reteFailure = null;
        function __reteAwait() {
          return __retePending.then(function (v) { return v; }, function (e) { __reteFailure = e; return 0; });
        }
        function __reteSuspend(makePromise) {
          if (!__reteSleeping) { __retePending = makePromise(); wasm.asyncify_start_unwind(__reteAD); __reteSleeping = true; return 0; }
          wasm.asyncify_stop_rewind(); __reteSleeping = false; return __reteRes;
        }
        function __reteFetchRanges(urlPtr, urlLen, offsPtr, lensPtr, n, dstPtr) { return __reteSuspend(() => __reteDoFetch(urlPtr, urlLen, offsPtr, lensPtr, n, dstPtr)); }
        function __reteFileLen(urlPtr, urlLen, outPtr) { return __reteSuspend(() => __reteDoLen(urlPtr, urlLen, outPtr)); }
        async function __reteDrive(thunk) {
          __reteStack();
          let r = thunk();
          while (wasm.asyncify_get_state() === 1) {
            wasm.asyncify_stop_unwind();
            __reteRes = await __reteAwait();
            wasm.asyncify_start_rewind(__reteAD);
            r = thunk();
          }
          return r;
        }
        // Asyncify allows exactly ONE suspended computation per instance: a
        // second entry while the first sleeps shares __reteAD/__reteSleeping and
        // both corrupt — the observed symptom was a fresh open whose length
        // probe was "answered" by a stale suspend in ~4 ms ("could not
        // determine length"). Serialize every driven entry through a promise
        // chain: cheap, and correct by construction.
        let __reteTurn = Promise.resolve();
        function __reteSerial(fn) {
          const run = __reteTurn.then(function () { __reteFailure = null; return fn(); }).then(function (v) { __reteFailure = null; return v; }, function (e) {
            const f = __reteFailure; __reteFailure = null;
            throw f || e;
          });
          __reteTurn = run.then(function () {}, function () {});
          return run;
        }
        exports.reteDrive = function (thunk) { return __reteSerial(function () { return __reteDrive(thunk); }); };
        exports.reteOpenRemote = function (url) { return __reteSerial(function () { return __reteOpenRemote(url); }); };
        // RAW-driven resident calls — the ROOT FIX for the "null function /
        // signature mismatch" family (proven in tests/gate/.cache/
        // asyncify_probe3.cjs: the wrapper-driven query traps at its first
        // suspend on a 17.5 GB file; the same query raw-driven completes in 12
        // suspend/rewind passes). A generated wasm-bindgen wrapper marshals its
        // arguments and unpacks its result tuple on EVERY drive pass; driving
        // the raw export instead marshals ONCE and touches the result only
        // after the rewind completes — exactly reteOpenRemote's shape.
        async function __reteCallRaw(call, unpackString) {
          __reteStack();
          let ret = call();
          while (wasm.asyncify_get_state() === 1) {
            wasm.asyncify_stop_unwind();
            __reteRes = await __reteAwait();
            wasm.asyncify_start_rewind(__reteAD);
            ret = call();
          }
          if (!unpackString) return ret;
          if (ret[3]) throw takeObject(ret[2]);
          try { return getStringFromWasm0(ret[0], ret[1]); }
          finally { wasm.__wbindgen_free(ret[0], ret[1], 1); }
        }
        // The query limits go in as one optional JSON string, the last argument of
        // the three query exports (an Option<String>: pointer 0 is none). Marshalled
        // once, like the query, and consumed by the callee.
        function __reteLimits(limits) {
          if (!limits) return [0, 0];
          const ptr = passStringToWasm0(limits, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
          return [ptr, WASM_VECTOR_LEN];
        }
        exports.reteQueryRemote = function (g, query, format, reasoned, unionDefault, limits) {
          return __reteSerial(function () {
            const ptr0 = passStringToWasm0(query, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            const len0 = WASM_VECTOR_LEN;
            const ptr1 = passStringToWasm0(format, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            const len1 = WASM_VECTOR_LEN;
            const lim = __reteLimits(limits);
            // The union-default-graph toggle, or any limit, routes through query_opts
            // (reason + union as i32 flags). The plain/reasoned exports stay the proven
            // path when neither is set — same marshal-once, raw-driven shape.
            if (unionDefault || lim[0]) {
              return __reteCallRaw(function () { return wasm.remotegraph_query_opts(g.__wbg_ptr, ptr0, len0, ptr1, len1, reasoned ? 1 : 0, unionDefault ? 1 : 0, lim[0], lim[1]); }, true);
            }
            const raw = reasoned ? wasm.remotegraph_query_reasoned : wasm.remotegraph_query;
            return __reteCallRaw(function () { return raw(g.__wbg_ptr, ptr0, len0, ptr1, len1); }, true);
          });
        };
        // The result handle (RemoteGraph.query_rows -> QueryRows): the query runs
        // raw-driven and the pointer is wrapped ONCE after the rewind, exactly as
        // reteOpenRemote does; every page is one more raw-driven call (its
        // dictionary chunks are range reads). QueryRows.vars()/len() read no
        // file, so the generated wrappers serve them.
        exports.reteQueryRowsRemote = function (g, query, reasoned, unionDefault, limits) {
          return __reteSerial(async function () {
            __reteStack();
            const ptr0 = passStringToWasm0(query, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            const len0 = WASM_VECTOR_LEN;
            const lim = __reteLimits(limits);
            const call = function () { return wasm.remotegraph_query_rows(g.__wbg_ptr, ptr0, len0, reasoned ? 1 : 0, unionDefault ? 1 : 0, lim[0], lim[1]); };
            let ret = call();
            while (wasm.asyncify_get_state() === 1) {
              wasm.asyncify_stop_unwind();
              __reteRes = await __reteAwait();
              wasm.asyncify_start_rewind(__reteAD);
              ret = call();
            }
            if (ret[2]) throw takeObject(ret[1]);
            const h = Object.create(QueryRows.prototype);
            h.__wbg_ptr = ret[0];
            QueryRowsFinalization.register(h, h.__wbg_ptr, h);
            return h;
          });
        };
        // The streamed result handle (RemoteGraph.query_rows_stream): as
        // reteQueryRowsRemote, with on_rows marshalled ONCE as a heap object
        // and released after the last pass. The engine calls it from inside the
        // query as an ordinary import call, so it runs once per batch however
        // many times the query suspends; it must not call back into the engine
        // (the worker's only posts a message).
        exports.reteQueryRowsStreamRemote = function (g, query, reasoned, unionDefault, onRows, wanted, everyMs, limits) {
          return __reteSerial(async function () {
            __reteStack();
            const ptr0 = passStringToWasm0(query, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            const len0 = WASM_VECTOR_LEN;
            const lim = __reteLimits(limits);
            const fn = addHeapObject(onRows);
            try {
              const call = function () { return wasm.remotegraph_query_rows_stream(g.__wbg_ptr, ptr0, len0, reasoned ? 1 : 0, unionDefault ? 1 : 0, fn, wanted >>> 0, +everyMs || 0, lim[0], lim[1]); };
              let ret = call();
              while (wasm.asyncify_get_state() === 1) {
                wasm.asyncify_stop_unwind();
                __reteRes = await __reteAwait();
                wasm.asyncify_start_rewind(__reteAD);
                ret = call();
              }
              if (ret[2]) throw takeObject(ret[1]);
              const h = Object.create(QueryRows.prototype);
              h.__wbg_ptr = ret[0];
              QueryRowsFinalization.register(h, h.__wbg_ptr, h);
              return h;
            } finally {
              dropObject(fn);
            }
          });
        };
        exports.reteRowsPageRemote = function (h, offset, limit) {
          return __reteSerial(function () {
            return __reteCallRaw(function () { return wasm.queryrows_page(h.__wbg_ptr, offset, limit); }, true);
          });
        };
        exports.retePrefixSearchRemote = function (g, prefix, limit) {
          return __reteSerial(function () {
            const ptr0 = passStringToWasm0(prefix, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            const len0 = WASM_VECTOR_LEN;
            return __reteCallRaw(function () { return wasm.remotegraph_prefix_search(g.__wbg_ptr, ptr0, len0, limit); }, true);
          });
        };
        // Full-text search, same raw shape. text_search_one takes ONE phrase
        // (the wasm side splits it into AND-ed words) precisely so this stays a
        // single string in / single string out: marshaling a JS array raw is
        // what produced the signature-mismatch traps above.
        exports.reteTextSearchRemote = function (g, phrase, limit) {
          return __reteSerial(function () {
            const ptr0 = passStringToWasm0(phrase, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            const len0 = WASM_VECTOR_LEN;
            return __reteCallRaw(function () { return wasm.remotegraph_text_search_one(g.__wbg_ptr, ptr0, len0, limit); }, true);
          });
        };
        // RAW-driven generic *_url call (schema_url, check_schema_url, shacl_url,
        // reach_url, why_url, …) — the worker's generic "call" path used to drive
        // the generated WRAPPER through suspend/rewind, which re-marshals its
        // arguments and runs its free()-epilogue on EVERY pass and trapped with
        // "null function or function signature mismatch" at the first suspend
        // (proven in tests/gate/.cache/schema_probe.cjs: wrapper-driven
        // schema_url traps; the same call raw-driven completes in 4 passes).
        // Every *_url export is string-in/string-out with the same multivalue
        // result tuple, so one marshaler covers them: a string becomes a
        // (ptr, len) pair, null/undefined an absent Option (0, 0), a boolean an
        // i32 — marshal ONCE, drive raw, unpack only after the rewind completes.
        exports.reteCallUrlRemote = function (fn) {
          const args = Array.prototype.slice.call(arguments, 1);
          return __reteSerial(function () {
            const raw = wasm[fn];
            if (typeof raw !== "function") return Promise.reject(new Error("no wasm export " + fn));
            const flat = [];
            for (let i = 0; i < args.length; i++) {
              const a = args[i];
              if (typeof a === "string") { flat.push(passStringToWasm0(a, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc), WASM_VECTOR_LEN); }
              else if (a === null || a === undefined) { flat.push(0, 0); }
              else if (typeof a === "boolean") { flat.push(a ? 1 : 0); }
              else { flat.push(a); }
            }
            return __reteCallRaw(function () { return raw.apply(null, flat); }, true);
          });
        };
        async function __reteOpenRemote(url) {
          __reteStack();
          const ptr0 = passStringToWasm0(url, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
          const len0 = WASM_VECTOR_LEN;
          let ret = wasm.remotegraph_new(ptr0, len0);
          while (wasm.asyncify_get_state() === 1) {
            wasm.asyncify_stop_unwind();
            __reteRes = await __reteAwait();
            wasm.asyncify_start_rewind(__reteAD);
            ret = wasm.remotegraph_new(ptr0, len0);
          }
          if (ret[2]) throw takeObject(ret[1]);
          const g = Object.create(RemoteGraph.prototype);
          g.__wbg_ptr = ret[0];
          RemoteGraphFinalization.register(g, g.__wbg_ptr, g);
          return g;
        };
        const import1 = { rete_fetch_ranges: __reteFetchRanges, rete_file_len: __reteFileLen,
          // LEAF panic reporter (never in asyncify-imports): the wasm-side hook
          // passes the raw panic Location so a crash logs file:line without any
          // fmt machinery (formatting is instrumented — a panic while the
          // instance is unwinding/rewinding would recurse forever).
          rete_panic_report: function (p, l, line) {
            try { console.error("rete-wasm panic at " + (l ? __reteStr(p, l) : "(unknown)") + ":" + line); } catch (e) { /* ignore */ }
          } };

    const import2 = import1;
    const import3 = import1;

    function __wbg_get_imports() {
        const import0 = {
            __proto__: null,
            __wbg___wbindgen_boolean_get_1a45e2c38d4d41b9: function(arg0) {
                const v = getObject(arg0);
                const ret = typeof(v) === 'boolean' ? v : undefined;
                return isLikeNone(ret) ? 0xFFFFFF : ret ? 1 : 0;
            },
            __wbg___wbindgen_debug_string_0accd80f45e5faa2: function(arg0, arg1) {
                const ret = debugString(getObject(arg1));
                const ptr1 = passStringToWasm0(ret, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
                const len1 = WASM_VECTOR_LEN;
                getDataViewMemory0().setInt32(arg0 + 4 * 1, len1, true);
                getDataViewMemory0().setInt32(arg0 + 4 * 0, ptr1, true);
            },
            __wbg___wbindgen_is_function_754e9f305ff6029e: function(arg0) {
                const ret = typeof(getObject(arg0)) === 'function';
                return ret;
            },
            __wbg___wbindgen_is_null_87c3bfe968c6a5ad: function(arg0) {
                const ret = getObject(arg0) === null;
                return ret;
            },
            __wbg___wbindgen_is_object_56732c2bc353f41d: function(arg0) {
                const val = getObject(arg0);
                const ret = typeof(val) === 'object' && val !== null;
                return ret;
            },
            __wbg___wbindgen_is_string_c236cabd84a4d769: function(arg0) {
                const ret = typeof(getObject(arg0)) === 'string';
                return ret;
            },
            __wbg___wbindgen_is_undefined_67b456be8673d3d7: function(arg0) {
                const ret = getObject(arg0) === undefined;
                return ret;
            },
            __wbg___wbindgen_number_get_9bb1761122181af2: function(arg0, arg1) {
                const obj = getObject(arg1);
                const ret = typeof(obj) === 'number' ? obj : undefined;
                getDataViewMemory0().setFloat64(arg0 + 8 * 1, isLikeNone(ret) ? 0 : ret, true);
                getDataViewMemory0().setInt32(arg0 + 4 * 0, !isLikeNone(ret), true);
            },
            __wbg___wbindgen_string_get_72bdf95d3ae505b1: function(arg0, arg1) {
                const obj = getObject(arg1);
                const ret = typeof(obj) === 'string' ? obj : undefined;
                var ptr1 = isLikeNone(ret) ? 0 : passStringToWasm0(ret, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
                var len1 = WASM_VECTOR_LEN;
                getDataViewMemory0().setInt32(arg0 + 4 * 1, len1, true);
                getDataViewMemory0().setInt32(arg0 + 4 * 0, ptr1, true);
            },
            __wbg___wbindgen_throw_1506f2235d1bdba0: function(arg0, arg1) {
                throw new Error(getStringFromWasm0(arg0, arg1));
            },
            __wbg_call_6e37a87ff352da3d: function() { return handleError(function (arg0, arg1, arg2, arg3, arg4) {
                const ret = getObject(arg0).call(getObject(arg1), getObject(arg2), getObject(arg3), getObject(arg4));
                return addHeapObject(ret);
            }, arguments); },
            __wbg_call_9c758de292015997: function() { return handleError(function (arg0, arg1, arg2) {
                const ret = getObject(arg0).call(getObject(arg1), getObject(arg2));
                return addHeapObject(ret);
            }, arguments); },
            __wbg_crypto_38df2bab126b63dc: function(arg0) {
                const ret = getObject(arg0).crypto;
                return addHeapObject(ret);
            },
            __wbg_encodeURIComponent_9ff907ad9d03c7bb: function(arg0, arg1) {
                const ret = encodeURIComponent(getStringFromWasm0(arg0, arg1));
                return addHeapObject(ret);
            },
            __wbg_getRandomValues_3f44b700395062e5: function() { return handleError(function (arg0, arg1) {
                globalThis.crypto.getRandomValues(getArrayU8FromWasm0(arg0, arg1));
            }, arguments); },
            __wbg_getRandomValues_c44a50d8cfdaebeb: function() { return handleError(function (arg0, arg1) {
                getObject(arg0).getRandomValues(getObject(arg1));
            }, arguments); },
            __wbg_get_de6a0f7d4d18a304: function() { return handleError(function (arg0, arg1) {
                const ret = Reflect.get(getObject(arg0), getObject(arg1));
                return addHeapObject(ret);
            }, arguments); },
            __wbg_length_4a591ecaa01354d9: function(arg0) {
                const ret = getObject(arg0).length;
                return ret;
            },
            __wbg_msCrypto_bd5a034af96bcba6: function(arg0) {
                const ret = getObject(arg0).msCrypto;
                return addHeapObject(ret);
            },
            __wbg_new_0_445c13a750296eb6: function() {
                const ret = new Date();
                return addHeapObject(ret);
            },
            __wbg_new_2ee370dca414d926: function() { return handleError(function () {
                const ret = new XMLHttpRequest();
                return addHeapObject(ret);
            }, arguments); },
            __wbg_new_50bb5ebeecef71a8: function(arg0, arg1) {
                const ret = new Error(getStringFromWasm0(arg0, arg1));
                return addHeapObject(ret);
            },
            __wbg_new_578aeef4b6b94378: function(arg0) {
                const ret = new Uint8Array(getObject(arg0));
                return addHeapObject(ret);
            },
            __wbg_new_a1b9f645bba64f0f: function() { return handleError(function () {
                const ret = new FileReaderSync();
                return addHeapObject(ret);
            }, arguments); },
            __wbg_new_d90091b82fdf5b91: function() {
                const ret = new Array();
                return addHeapObject(ret);
            },
            __wbg_new_with_length_36a4998e27b014c5: function(arg0) {
                const ret = new Uint8Array(arg0 >>> 0);
                return addHeapObject(ret);
            },
            __wbg_node_84ea875411254db1: function(arg0) {
                const ret = getObject(arg0).node;
                return addHeapObject(ret);
            },
            __wbg_now_190933fa139cc119: function() {
                const ret = Date.now();
                return ret;
            },
            __wbg_open_837bab9ccb9e06da: function() { return handleError(function (arg0, arg1, arg2, arg3, arg4, arg5) {
                getObject(arg0).open(getStringFromWasm0(arg1, arg2), getStringFromWasm0(arg3, arg4), arg5 !== 0);
            }, arguments); },
            __wbg_process_44c7a14e11e9f69e: function(arg0) {
                const ret = getObject(arg0).process;
                return addHeapObject(ret);
            },
            __wbg_prototypesetcall_3249fc62a0fafa30: function(arg0, arg1, arg2) {
                Uint8Array.prototype.set.call(getArrayU8FromWasm0(arg0, arg1), getObject(arg2));
            },
            __wbg_push_a6822215aa43e71c: function(arg0, arg1) {
                const ret = getObject(arg0).push(getObject(arg1));
                return ret;
            },
            __wbg_randomFillSync_6c25eac9869eb53c: function() { return handleError(function (arg0, arg1) {
                getObject(arg0).randomFillSync(takeObject(arg1));
            }, arguments); },
            __wbg_readAsArrayBuffer_f1b8da05559618d9: function() { return handleError(function (arg0, arg1) {
                const ret = getObject(arg0).readAsArrayBuffer(getObject(arg1));
                return addHeapObject(ret);
            }, arguments); },
            __wbg_require_b4edbdcf3e2a1ef0: function() { return handleError(function () {
                const ret = module.require;
                return addHeapObject(ret);
            }, arguments); },
            __wbg_responseText_266ec252b6be1e56: function() { return handleError(function (arg0, arg1) {
                const ret = getObject(arg1).responseText;
                var ptr1 = isLikeNone(ret) ? 0 : passStringToWasm0(ret, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
                var len1 = WASM_VECTOR_LEN;
                getDataViewMemory0().setInt32(arg0 + 4 * 1, len1, true);
                getDataViewMemory0().setInt32(arg0 + 4 * 0, ptr1, true);
            }, arguments); },
            __wbg_send_4e22a258e556a44c: function() { return handleError(function (arg0, arg1, arg2) {
                getObject(arg0).send(arg1 === 0 ? undefined : getStringFromWasm0(arg1, arg2));
            }, arguments); },
            __wbg_setRequestHeader_b5e8e6d03614f3e5: function() { return handleError(function (arg0, arg1, arg2, arg3, arg4) {
                getObject(arg0).setRequestHeader(getStringFromWasm0(arg1, arg2), getStringFromWasm0(arg3, arg4));
            }, arguments); },
            __wbg_set_6e30c9374c26414c: function() { return handleError(function (arg0, arg1, arg2) {
                const ret = Reflect.set(getObject(arg0), getObject(arg1), getObject(arg2));
                return ret;
            }, arguments); },
            __wbg_set_name_3c3fc49c8f747e56: function(arg0, arg1, arg2) {
                getObject(arg0).name = getStringFromWasm0(arg1, arg2);
            },
            __wbg_size_9970092b88b1094c: function(arg0) {
                const ret = getObject(arg0).size;
                return ret;
            },
            __wbg_slice_02bb778501725738: function() { return handleError(function (arg0, arg1, arg2) {
                const ret = getObject(arg0).slice(arg1, arg2);
                return addHeapObject(ret);
            }, arguments); },
            __wbg_static_accessor_GLOBAL_9d53f2689e622ca1: function() {
                const ret = typeof global === 'undefined' ? null : global;
                return isLikeNone(ret) ? 0 : addHeapObject(ret);
            },
            __wbg_static_accessor_GLOBAL_THIS_a1a35cec07001a8a: function() {
                const ret = typeof globalThis === 'undefined' ? null : globalThis;
                return isLikeNone(ret) ? 0 : addHeapObject(ret);
            },
            __wbg_static_accessor_SELF_4c59f6c7ea29a144: function() {
                const ret = typeof self === 'undefined' ? null : self;
                return isLikeNone(ret) ? 0 : addHeapObject(ret);
            },
            __wbg_static_accessor_WINDOW_e70ae9f2eb052253: function() {
                const ret = typeof window === 'undefined' ? null : window;
                return isLikeNone(ret) ? 0 : addHeapObject(ret);
            },
            __wbg_status_214edd0820ca76fc: function() { return handleError(function (arg0) {
                const ret = getObject(arg0).status;
                return ret;
            }, arguments); },
            __wbg_subarray_4aa221f6a4f5ab22: function(arg0, arg1, arg2) {
                const ret = getObject(arg0).subarray(arg1 >>> 0, arg2 >>> 0);
                return addHeapObject(ret);
            },
            __wbg_toISOString_d485be0388a74494: function(arg0) {
                const ret = getObject(arg0).toISOString();
                return addHeapObject(ret);
            },
            __wbg_versions_276b2795b1c6a219: function(arg0) {
                const ret = getObject(arg0).versions;
                return addHeapObject(ret);
            },
            __wbindgen_cast_0000000000000001: function(arg0) {
                // Cast intrinsic for `F64 -> Externref`.
                const ret = arg0;
                return addHeapObject(ret);
            },
            __wbindgen_cast_0000000000000002: function(arg0, arg1) {
                // Cast intrinsic for `Ref(Slice(U8)) -> NamedExternref("Uint8Array")`.
                const ret = getArrayU8FromWasm0(arg0, arg1);
                return addHeapObject(ret);
            },
            __wbindgen_cast_0000000000000003: function(arg0, arg1) {
                // Cast intrinsic for `Ref(String) -> Externref`.
                const ret = getStringFromWasm0(arg0, arg1);
                return addHeapObject(ret);
            },
            __wbindgen_object_clone_ref: function(arg0) {
                const ret = getObject(arg0);
                return addHeapObject(ret);
            },
            __wbindgen_object_drop_ref: function(arg0) {
                takeObject(arg0);
            },
        };
        return {
            __proto__: null,
            "./rete_wasm_bg.js": import0,
            "env": import1,
            "env": import2,
            "env": import3,
        };
    }

    const CsrArraysFinalization = (typeof FinalizationRegistry === 'undefined')
        ? { register: () => {}, unregister: () => {} }
        : new FinalizationRegistry(ptr => wasm.__wbg_csrarrays_free(ptr, 1));
    const EdgeArraysFinalization = (typeof FinalizationRegistry === 'undefined')
        ? { register: () => {}, unregister: () => {} }
        : new FinalizationRegistry(ptr => wasm.__wbg_edgearrays_free(ptr, 1));
    const EdgeStreamFinalization = (typeof FinalizationRegistry === 'undefined')
        ? { register: () => {}, unregister: () => {} }
        : new FinalizationRegistry(ptr => wasm.__wbg_edgestream_free(ptr, 1));
    const FederationSetFinalization = (typeof FinalizationRegistry === 'undefined')
        ? { register: () => {}, unregister: () => {} }
        : new FinalizationRegistry(ptr => wasm.__wbg_federationset_free(ptr, 1));
    const GraphFinalization = (typeof FinalizationRegistry === 'undefined')
        ? { register: () => {}, unregister: () => {} }
        : new FinalizationRegistry(ptr => wasm.__wbg_graph_free(ptr, 1));
    const QuadCursorFinalization = (typeof FinalizationRegistry === 'undefined')
        ? { register: () => {}, unregister: () => {} }
        : new FinalizationRegistry(ptr => wasm.__wbg_quadcursor_free(ptr, 1));
    const QueryColumnsFinalization = (typeof FinalizationRegistry === 'undefined')
        ? { register: () => {}, unregister: () => {} }
        : new FinalizationRegistry(ptr => wasm.__wbg_querycolumns_free(ptr, 1));
    const QueryRowsFinalization = (typeof FinalizationRegistry === 'undefined')
        ? { register: () => {}, unregister: () => {} }
        : new FinalizationRegistry(ptr => wasm.__wbg_queryrows_free(ptr, 1));
    const RemoteGraphFinalization = (typeof FinalizationRegistry === 'undefined')
        ? { register: () => {}, unregister: () => {} }
        : new FinalizationRegistry(ptr => wasm.__wbg_remotegraph_free(ptr, 1));

    function addHeapObject(obj) {
        if (heap_next === heap.length) heap.push(heap.length + 1);
        const idx = heap_next;
        heap_next = heap[idx];

        heap[idx] = obj;
        return idx;
    }

    function _assertClass(instance, klass) {
        if (!(instance instanceof klass)) {
            throw new Error(`expected instance of ${klass.name}`);
        }
    }

    function addBorrowedObject(obj) {
        if (stack_pointer == 1) throw new Error('out of js stack');
        heap[--stack_pointer] = obj;
        return stack_pointer;
    }

    function debugString(val) {
        // primitive types
        const type = typeof val;
        if (type == 'number' || type == 'boolean' || val == null) {
            return  `${val}`;
        }
        if (type == 'string') {
            return `"${val}"`;
        }
        if (type == 'symbol') {
            const description = val.description;
            if (description == null) {
                return 'Symbol';
            } else {
                return `Symbol(${description})`;
            }
        }
        if (type == 'function') {
            const name = val.name;
            if (typeof name == 'string' && name.length > 0) {
                return `Function(${name})`;
            } else {
                return 'Function';
            }
        }
        // objects
        if (Array.isArray(val)) {
            const length = val.length;
            let debug = '[';
            if (length > 0) {
                debug += debugString(val[0]);
            }
            for(let i = 1; i < length; i++) {
                debug += ', ' + debugString(val[i]);
            }
            debug += ']';
            return debug;
        }
        // Test for built-in
        const builtInMatches = /\[object ([^\]]+)\]/.exec(toString.call(val));
        let className;
        if (builtInMatches && builtInMatches.length > 1) {
            className = builtInMatches[1];
        } else {
            // Failed to match the standard '[object ClassName]'
            return toString.call(val);
        }
        if (className == 'Object') {
            // we're a user defined class or Object
            // JSON.stringify avoids problems with cycles, and is generally much
            // easier than looping through ownProperties of `val`.
            try {
                return 'Object(' + JSON.stringify(val) + ')';
            } catch (_) {
                return 'Object';
            }
        }
        // errors
        if (val instanceof Error) {
            return `${val.name}: ${val.message}\n${val.stack}`;
        }
        // TODO we could test for more things here, like `Set`s and `Map`s.
        return className;
    }

    function dropObject(idx) {
        if (idx < 1028) return;
        heap[idx] = heap_next;
        heap_next = idx;
    }

    function getArrayJsValueFromWasm0(ptr, len) {
        ptr = ptr >>> 0;
        const mem = getDataViewMemory0();
        const result = [];
        for (let i = ptr; i < ptr + 4 * len; i += 4) {
            result.push(takeObject(mem.getUint32(i, true)));
        }
        return result;
    }

    function getArrayU32FromWasm0(ptr, len) {
        ptr = ptr >>> 0;
        return getUint32ArrayMemory0().subarray(ptr / 4, ptr / 4 + len);
    }

    function getArrayU8FromWasm0(ptr, len) {
        ptr = ptr >>> 0;
        return getUint8ArrayMemory0().subarray(ptr / 1, ptr / 1 + len);
    }

    let cachedDataViewMemory0 = null;
    function getDataViewMemory0() {
        if (cachedDataViewMemory0 === null || cachedDataViewMemory0.buffer.detached === true || (cachedDataViewMemory0.buffer.detached === undefined && cachedDataViewMemory0.buffer !== wasm.memory.buffer)) {
            cachedDataViewMemory0 = new DataView(wasm.memory.buffer);
        }
        return cachedDataViewMemory0;
    }

    function getStringFromWasm0(ptr, len) {
        return decodeText(ptr >>> 0, len);
    }

    let cachedUint32ArrayMemory0 = null;
    function getUint32ArrayMemory0() {
        if (cachedUint32ArrayMemory0 === null || cachedUint32ArrayMemory0.byteLength === 0) {
            cachedUint32ArrayMemory0 = new Uint32Array(wasm.memory.buffer);
        }
        return cachedUint32ArrayMemory0;
    }

    let cachedUint8ArrayMemory0 = null;
    function getUint8ArrayMemory0() {
        if (cachedUint8ArrayMemory0 === null || cachedUint8ArrayMemory0.byteLength === 0) {
            cachedUint8ArrayMemory0 = new Uint8Array(wasm.memory.buffer);
        }
        return cachedUint8ArrayMemory0;
    }

    function getObject(idx) { return heap[idx]; }

    function handleError(f, args) {
        try {
            return f.apply(this, args);
        } catch (e) {
            wasm.__wbindgen_exn_store(addHeapObject(e));
        }
    }

    let heap = new Array(1024).fill(undefined);
    heap.push(undefined, null, true, false);

    let heap_next = heap.length;

    function isLikeNone(x) {
        return x === undefined || x === null;
    }

    function passArray32ToWasm0(arg, malloc) {
        const ptr = malloc(arg.length * 4, 4) >>> 0;
        getUint32ArrayMemory0().set(arg, ptr / 4);
        WASM_VECTOR_LEN = arg.length;
        return ptr;
    }

    function passArray8ToWasm0(arg, malloc) {
        const ptr = malloc(arg.length * 1, 1) >>> 0;
        getUint8ArrayMemory0().set(arg, ptr / 1);
        WASM_VECTOR_LEN = arg.length;
        return ptr;
    }

    function passArrayJsValueToWasm0(array, malloc) {
        const ptr = malloc(array.length * 4, 4) >>> 0;
        const mem = getDataViewMemory0();
        for (let i = 0; i < array.length; i++) {
            mem.setUint32(ptr + 4 * i, addHeapObject(array[i]), true);
        }
        WASM_VECTOR_LEN = array.length;
        return ptr;
    }

    function passStringToWasm0(arg, malloc, realloc) {
        if (realloc === undefined) {
            const buf = cachedTextEncoder.encode(arg);
            const ptr = malloc(buf.length, 1) >>> 0;
            getUint8ArrayMemory0().subarray(ptr, ptr + buf.length).set(buf);
            WASM_VECTOR_LEN = buf.length;
            return ptr;
        }

        let len = arg.length;
        let ptr = malloc(len, 1) >>> 0;

        const mem = getUint8ArrayMemory0();

        let offset = 0;

        for (; offset < len; offset++) {
            const code = arg.charCodeAt(offset);
            if (code > 0x7F) break;
            mem[ptr + offset] = code;
        }
        if (offset !== len) {
            if (offset !== 0) {
                arg = arg.slice(offset);
            }
            ptr = realloc(ptr, len, len = offset + arg.length * 3, 1) >>> 0;
            const view = getUint8ArrayMemory0().subarray(ptr + offset, ptr + len);
            const ret = cachedTextEncoder.encodeInto(arg, view);

            offset += ret.written;
            ptr = realloc(ptr, len, offset, 1) >>> 0;
        }

        WASM_VECTOR_LEN = offset;
        return ptr;
    }

    let stack_pointer = 1024;

    function takeObject(idx) {
        const ret = getObject(idx);
        dropObject(idx);
        return ret;
    }

    let cachedTextDecoder = new TextDecoder('utf-8', { ignoreBOM: true, fatal: true });
    cachedTextDecoder.decode();
    function decodeText(ptr, len) {
        return cachedTextDecoder.decode(getUint8ArrayMemory0().subarray(ptr, ptr + len));
    }

    const cachedTextEncoder = new TextEncoder();

    if (!('encodeInto' in cachedTextEncoder)) {
        cachedTextEncoder.encodeInto = function (arg, view) {
            const buf = cachedTextEncoder.encode(arg);
            view.set(buf);
            return {
                read: arg.length,
                written: buf.length
            };
        };
    }

    let WASM_VECTOR_LEN = 0;

    let wasmModule, wasmInstance, wasm;
    function __wbg_finalize_init(instance, module) {
        wasmInstance = instance;
        wasm = instance.exports;
        wasmModule = module;
        cachedDataViewMemory0 = null;
        cachedUint32ArrayMemory0 = null;
        cachedUint8ArrayMemory0 = null;
        wasm.__wbindgen_start();
        return wasm;
    }

    async function __wbg_load(module, imports) {
        if (typeof Response === 'function' && module instanceof Response) {
            if (typeof WebAssembly.instantiateStreaming === 'function') {
                try {
                    return await WebAssembly.instantiateStreaming(module, imports);
                } catch (e) {
                    const validResponse = module.ok && expectedResponseType(module.type);

                    if (validResponse && module.headers.get('Content-Type') !== 'application/wasm') {
                        console.warn("`WebAssembly.instantiateStreaming` failed because your server does not serve Wasm with `application/wasm` MIME type. Falling back to `WebAssembly.instantiate` which is slower. Original error:\n", e);

                    } else { throw e; }
                }
            }

            const bytes = await module.arrayBuffer();
            return await WebAssembly.instantiate(bytes, imports);
        } else {
            const instance = await WebAssembly.instantiate(module, imports);

            if (instance instanceof WebAssembly.Instance) {
                return { instance, module };
            } else {
                return instance;
            }
        }

        function expectedResponseType(type) {
            switch (type) {
                case 'basic': case 'cors': case 'default': return true;
            }
            return false;
        }
    }

    function initSync(module) {
        if (wasm !== undefined) return wasm;


        if (module !== undefined) {
            if (Object.getPrototypeOf(module) === Object.prototype) {
                ({module} = module)
            } else {
                console.warn('using deprecated parameters for `initSync()`; pass a single object instead')
            }
        }

        const imports = __wbg_get_imports();
        if (!(module instanceof WebAssembly.Module)) {
            module = new WebAssembly.Module(module);
        }
        const instance = new WebAssembly.Instance(module, imports);
        return __wbg_finalize_init(instance, module);
    }

    async function __wbg_init(module_or_path) {
        if (wasm !== undefined) return wasm;


        if (module_or_path !== undefined) {
            if (Object.getPrototypeOf(module_or_path) === Object.prototype) {
                ({module_or_path} = module_or_path)
            } else {
                console.warn('using deprecated parameters for the initialization function; pass a single object instead')
            }
        }

        if (module_or_path === undefined && script_src !== undefined) {
            module_or_path = script_src.replace(/\.js$/, "_bg.wasm");
        }
        const imports = __wbg_get_imports();

        if (typeof module_or_path === 'string' || (typeof Request === 'function' && module_or_path instanceof Request) || (typeof URL === 'function' && module_or_path instanceof URL)) {
            throw new Error('async variant: pass bytes, not a URL');
        }

        const { instance, module } = await __wbg_load(await module_or_path, imports);

        return __wbg_finalize_init(instance, module);
    }

    return Object.assign(__wbg_init, { initSync }, exports);
})({ __proto__: null });
