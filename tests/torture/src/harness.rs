//! Shared execution context and report types for `rete-torture` suites.
//!
//! All suite modules target this exact contract so independent suites compose
//! into one unified TH3-style report.

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
pub enum RunMode {
    Fast,
    Standard,
    Soak,
}

impl RunMode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Fast => "fast",
            Self::Standard => "standard",
            Self::Soak => "soak",
        }
    }
}

impl std::fmt::Display for RunMode {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.as_str())
    }
}

#[derive(Debug, Clone)]
pub struct SuiteCtx {
    pub repo_root: std::path::PathBuf,
    pub mode: RunMode,
    pub seed: u64,
    pub live: bool,
    pub filter: Option<String>,
}

impl SuiteCtx {
    pub fn matches_filter(&self, name: &str) -> bool {
        match &self.filter {
            None => true,
            Some(pat) if pat.is_empty() => true,
            Some(pat) => {
                name.contains(pat.as_str())
                    || name
                        .to_ascii_lowercase()
                        .contains(&pat.to_ascii_lowercase())
            }
        }
    }
}

#[derive(Debug, Clone, Default, serde::Serialize)]
pub struct SuiteReport {
    pub suite: String,
    pub cases: usize,
    pub assertions: usize,
    pub matrix_runs: usize,
    pub elapsed_ms: u128,
    pub failures: Vec<String>,
    pub notes: Vec<String>,
}

impl SuiteReport {
    pub fn new(suite: &str) -> Self {
        Self {
            suite: suite.to_string(),
            ..Default::default()
        }
    }

    pub fn check(&mut self, cond: bool, msg: impl FnOnce() -> String) {
        self.assertions += 1;
        if !cond {
            self.failures.push(msg());
        }
    }

    pub fn check_eq<T: PartialEq + std::fmt::Debug>(&mut self, got: T, want: T, label: &str) {
        self.assertions += 1;
        if got != want {
            self.failures
                .push(format!("{label}: got {got:?}, expected {want:?}"));
        }
    }

    pub fn fail(&mut self, msg: impl Into<String>) {
        self.assertions += 1;
        self.failures.push(msg.into());
    }

    pub fn pass(&mut self) {
        self.assertions += 1;
    }

    pub fn note(&mut self, msg: impl Into<String>) {
        self.notes.push(msg.into());
    }

    pub fn is_ok(&self) -> bool {
        self.failures.is_empty()
    }
}
