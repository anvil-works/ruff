//! Import positions and clauses for inferred-declaration tracking and resource moves.
//! Ty resolves the modules; this visitor only supplies Python syntax.
use crate::positions::Positions;
use ruff_python_ast::visitor::{Visitor, walk_expr, walk_stmt};
use ruff_python_ast::{Expr, Identifier, PySourceType, PythonVersion, Stmt};
use ruff_python_parser::parse_unchecked_source;
use ruff_python_stdlib::sys::is_known_standard_library;
use ruff_text_size::{Ranged, TextRange, TextSize};
use serde_json::{Value, json};
use wasm_bindgen::prelude::*;

#[wasm_bindgen(js_name = sourceImports)]
pub fn source_imports(source: &str) -> String {
    let parsed = parse_unchecked_source(source, PySourceType::Python);
    let mut imports = Imports {
        positions: Positions::new(source),
        items: Vec::new(),
    };
    imports.visit_body(&parsed.syntax().body);
    json!(imports.items).to_string()
}

struct Imports<'a> {
    positions: Positions<'a>,
    items: Vec<Value>,
}

fn stdlib_module(name: &str) -> bool {
    let root = name.split('.').next().unwrap_or_default();
    // Removed stdlib modules must remain import errors on newer runtimes,
    // rather than looking like third-party libraries without declarations.
    PythonVersion::iter().any(|version| is_known_standard_library(version.minor, root))
}

impl Imports<'_> {
    fn names(&self, name: &Identifier) -> Vec<Value> {
        let mut offset = name.start();
        name.split('.')
            .filter(|part| *part != "*")
            .map(|part| {
                let position = self.positions.at(offset);
                offset += TextSize::of(part) + TextSize::of(".");
                position
            })
            .collect()
    }
}

impl<'ast> Visitor<'ast> for Imports<'_> {
    fn visit_stmt(&mut self, statement: &'ast Stmt) {
        match statement {
            Stmt::Import(import) => {
                for alias in &import.names {
                    self.items.push(json!({ "module": alias.name.as_str(),
                        "relative": false, "stdlib": stdlib_module(&alias.name),
                        "positions": self.names(&alias.name) }));
                }
            }
            Stmt::ImportFrom(import) => {
                let bindings: Vec<_> = import
                    .names
                    .iter()
                    .map(|alias| {
                        json!({
                            "name": alias.name.as_str(),
                            "alias": alias.asname.as_ref().unwrap_or(&alias.name).as_str(),
                        })
                    })
                    .collect();
                let positions: Vec<_> = import
                    .module
                    .iter()
                    .flat_map(|module| self.names(module))
                    .chain(
                        import
                            .names
                            .iter()
                            .flat_map(|alias| self.names(&alias.name)),
                    )
                    .collect();
                self.items.push(
                    json!({ "module": import.module.as_ref().map(|name| name.as_str()),
                    "stdlib": import.module.as_ref().is_some_and(|name| stdlib_module(name)),
                    "relative": import.level > 0, "positions": positions, "bindings": bindings }),
                );
            }
            _ => walk_stmt(self, statement),
        }
    }

    fn visit_expr(&mut self, _expression: &'ast Expr) {}
}

/// Import clauses and ranges needed to preserve bindings across a resource move.
#[wasm_bindgen(js_name = moveImports)]
pub fn move_imports(source: &str) -> String {
    let parsed = parse_unchecked_source(source, PySourceType::Python);
    let mut imports = MoveImports {
        source,
        positions: Positions::new(source),
        items: Vec::new(),
    };
    imports.visit_body(&parsed.syntax().body);
    json!(imports.items).to_string()
}

struct MoveImports<'a> {
    source: &'a str,
    positions: Positions<'a>,
    items: Vec<Value>,
}

impl MoveImports<'_> {
    fn range(&self, range: TextRange) -> Value {
        json!({
            "start": self.positions.at(range.start()),
            "end": self.positions.at(range.end()),
        })
    }

    fn leaf(&self, name: &Identifier) -> Value {
        let leaf = name.rsplit('.').next().unwrap_or(name.as_str());
        json!(self.positions.at(name.end() - TextSize::of(leaf)))
    }
}

impl<'ast> Visitor<'ast> for MoveImports<'_> {
    fn visit_stmt(&mut self, statement: &'ast Stmt) {
        match statement {
            Stmt::Import(import) => {
                for alias in &import.names {
                    self.items.push(json!({
                        "module": alias.name.as_str(),
                        "position": self.leaf(&alias.name),
                        "aliased": alias.asname.is_some(),
                        "range": self.range(alias.name.range()),
                    }));
                }
            }
            Stmt::ImportFrom(import) => {
                // Replace everything from right after `from` through the module or dots
                // (including any whitespace after `from`); callers prepend a single space.
                // For a dots-only clause, find the last dot before `import`.
                let start = import.start() + TextSize::of("from");
                let end = if let Some(module) = &import.module {
                    module.end()
                } else {
                    let clause = &self.source[usize::from(start)..usize::from(import.end())];
                    let Some(dot) = clause
                        .char_indices()
                        .take_while(|(_, ch)| ch.is_whitespace() || matches!(ch, '.' | '\\'))
                        .filter(|(_, ch)| *ch == '.')
                        .last()
                    else {
                        return;
                    };
                    start + TextSize::try_from(dot.0 + 1).unwrap()
                };
                self.items.push(json!({
                    "module": import.module.as_ref().map(Identifier::as_str),
                    "level": import.level,
                    "position": import.module.as_ref().map(|name| self.leaf(name)),
                    "range": self.range(TextRange::new(start, end)),
                    "statementRange": self.range(import.range()),
                    "hasComment": self.source[usize::from(import.start())..usize::from(import.end())].contains('#'),
                    "bindings": import.names.iter().map(|alias| json!({
                        "name": alias.name.as_str(),
                        "alias": alias.asname.as_ref().map(Identifier::as_str),
                        "position": self.positions.at(alias.name.start()),
                    })).collect::<Vec<_>>(),
                }));
            }
            _ => walk_stmt(self, statement),
        }
    }

    fn visit_expr(&mut self, _expression: &'ast Expr) {}
}

/// Positions for the on-demand client graph only. A function's decorators and
/// defaults run at definition time, so defer just its body.
#[wasm_bindgen(js_name = clientLoadScopes)]
pub fn client_load_scopes(source: &str) -> String {
    let parsed = parse_unchecked_source(source, PySourceType::Python);
    let mut scopes = LoadScopes {
        positions: Positions::new(source),
        deferred: Vec::new(),
        type_only: Vec::new(),
    };
    scopes.visit_body(&parsed.syntax().body);
    json!({"deferred": scopes.deferred, "typeOnly": scopes.type_only}).to_string()
}

struct LoadScopes<'a> {
    positions: Positions<'a>,
    deferred: Vec<Value>,
    type_only: Vec<Value>,
}

impl LoadScopes<'_> {
    fn body_range(&self, body: &[Stmt]) -> Option<Value> {
        Some(json!({
            "start": self.positions.at(body.first()?.start()),
            "end": self.positions.at(body.last()?.end()),
        }))
    }
}

impl<'ast> Visitor<'ast> for LoadScopes<'_> {
    fn visit_stmt(&mut self, statement: &'ast Stmt) {
        match statement {
            Stmt::FunctionDef(function) => {
                if let Some(mut range) = self.body_range(&function.body) {
                    range["definition"] = self.positions.at(function.name.start());
                    self.deferred.push(range);
                }
            }
            Stmt::If(branch) => {
                let type_checking = match branch.test.as_ref() {
                    Expr::Name(name) => name.id == "TYPE_CHECKING",
                    Expr::Attribute(attr) => {
                        attr.attr.as_str() == "TYPE_CHECKING"
                            && matches!(attr.value.as_ref(), Expr::Name(name) if name.id == "typing")
                    }
                    _ => false,
                };
                if type_checking && let Some(range) = self.body_range(&branch.body) {
                    self.type_only.push(range);
                }
            }
            _ => {}
        }
        walk_stmt(self, statement);
    }

    fn visit_expr(&mut self, expression: &'ast Expr) {
        // Registering a lambda callback evaluates its defaults but skips its body.
        if let Expr::Lambda(lambda) = expression {
            self.deferred.push(json!({
                "definition": self.positions.at(lambda.start()),
                "start": self.positions.at(lambda.body.start()),
                "end": self.positions.at(lambda.body.end()),
            }));
        }
        walk_expr(self, expression);
    }
}
