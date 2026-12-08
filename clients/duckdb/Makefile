# Built by DuckDB's extension-ci-tools (git submodule), the same targets the
# community-extensions CI calls: `make configure`, `make release`, `make test_release`.
PROJ_DIR := $(dir $(abspath $(lastword $(MAKEFILE_LIST))))

EXTENSION_NAME=rete

# The stable C API (C_STRUCT): the binary is not tied to one DuckDB release.
USE_UNSTABLE_C_API=0

# The oldest DuckDB the binary loads in.
TARGET_DUCKDB_VERSION=v1.2.0

all: configure release

include extension-ci-tools/makefiles/c_api_extensions/base.Makefile
include extension-ci-tools/makefiles/c_api_extensions/rust.Makefile

configure: venv platform extension_version

# The SQL tests read graphs built from test/data/*.nt by the engine this
# extension links (the repository tracks sources, not .rete files). They are
# built with the extension, not with the tests: CI runs the build step in the
# compiler's environment (MSVC on Windows) and the test step outside it, where
# cargo would rebuild the C dependencies (zstd, ring) and find no compiler.
FIXTURES=$(patsubst %.nt,%.rete,$(wildcard test/data/*.nt))

debug: build_extension_library_debug build_extension_with_metadata_debug fixtures
release: build_extension_library_release build_extension_with_metadata_release fixtures

test/data/%.rete: test/data/%.nt
	cargo run --release --quiet --example fixture -- $< $@
fixtures: $(FIXTURES)

test: test_debug
test_debug: fixtures test_extension_debug
test_release: fixtures test_extension_release

clean: clean_build clean_rust
	rm -f $(FIXTURES)
clean_all: clean_configure clean

.PHONY: fixtures test test_debug test_release
