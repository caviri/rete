#!/usr/bin/env node
// comunica-sparql with .rete files as sources:
//   comunica-sparql-rete https://example.org/data.rete "SELECT * WHERE { ?s ?p ?o } LIMIT 10"
const { runArgsInProcessStatic } = require('@comunica/runner-cli');

runArgsInProcessStatic(require('../engine-default.js')());
