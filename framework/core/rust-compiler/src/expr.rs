//! Rewrites a template expression so that its free names read from the component.
//!
//! `count + 1` becomes `_ctx.count + 1`, while names the expression binds itself, loop
//! variables, globals, property names and object keys stay as written. Both generators use
//! this one scanner so client and SSR code agree on what a name refers to.
//!
//! It is a scanner, not a JavaScript parser. It knows about strings, template literals
//! (`${}` parts are rewritten), member access (`a.b`, `a?.b`), object literals (keys and
//! shorthand), arrow function parameters, `let`/`const`/`var` in handlers and spread.

use once_cell::sync::Lazy;
use std::collections::HashSet;

/// Names that are never read from the component.
pub static JS_GLOBALS: Lazy<HashSet<&'static str>> = Lazy::new(|| {
    [
        // literals / special values
        "true", "false", "null", "undefined", "NaN", "Infinity",
        // keywords
        "typeof", "instanceof", "in", "of", "new", "delete", "void",
        "return", "if", "else", "for", "while", "do", "switch", "case", "default",
        "break", "continue", "throw", "try", "catch", "finally",
        "class", "function", "var", "let", "const", "import", "export",
        "async", "await", "yield", "static", "super", "this",
        // TypeScript
        "as", "satisfies",
        // globals
        "console", "Math", "JSON", "Object", "Array", "String", "Number", "BigInt",
        "Boolean", "Date", "RegExp", "Error", "Promise", "Map", "Set", "WeakMap", "WeakSet",
        "Symbol", "Intl", "Reflect", "globalThis", "window", "document",
        "parseInt", "parseFloat", "isNaN", "isFinite",
        "encodeURI", "decodeURI", "encodeURIComponent", "decodeURIComponent",
        // the component itself, written out
        "_ctx",
    ]
    .into_iter()
    .collect()
});

/// What the names in an expression refer to.
pub struct Names<'a> {
    /// Loop variables and other names bound by the template.
    pub is_local: &'a dyn Fn(&str) -> bool,
    /// Loop items passed as accessors (client): `row` is written as `row()`.
    pub is_item: &'a dyn Fn(&str) -> bool,
    /// SSR output: component values go through `ssrVal`, and loop items are plain values, so
    /// an explicit `row()` is written as `row`.
    pub ssr: bool,
    /// Extra names the expression may use, such as `$event` in handlers.
    pub extra: &'a [&'a str],
    /// Extra globals, such as the SSR runtime helpers.
    pub globals: &'a [&'a str],
}

#[derive(Clone, Copy, PartialEq)]
enum Br {
    Paren,
    Square,
    Object,
    Block,
}

struct ArrowScope {
    names: Vec<String>,
    /// Bracket depth where the arrow function starts.
    depth: usize,
    /// `=>` was seen.
    body: bool,
    /// The body is a `{ }` block.
    block: bool,
}

struct Rewriter<'n, 'a> {
    c: Vec<char>,
    i: usize,
    out: String,
    names: &'n Names<'a>,
    stack: Vec<Br>,
    arrows: Vec<ArrowScope>,
    /// Names declared with let/const/var (handlers), visible to the end.
    declared: Vec<String>,
    /// The last significant character copied from the source.
    prev: Option<char>,
    /// The last word copied (identifier or keyword), when it was the last token.
    prev_word: Option<String>,
}

/// Rewrites `expr` with the names in `names`.
pub fn rewrite(expr: &str, names: &Names) -> String {
    let mut r = Rewriter {
        c: expr.chars().collect(),
        i: 0,
        out: String::with_capacity(expr.len() + 16),
        names,
        stack: Vec::new(),
        arrows: Vec::new(),
        declared: Vec::new(),
        prev: None,
        prev_word: None,
    };
    r.code(false);
    r.out
}

/// Whether `s` is a function expression (`() => ...`, `x => ...`, `async (e) => ...`,
/// `function () {}`), which a handler uses as the handler itself.
pub fn is_function_expression(s: &str) -> bool {
    let mut s = s.trim();
    if let Some(rest) = s.strip_prefix("async") {
        if rest.starts_with(|c: char| c.is_whitespace() || c == '(') {
            s = rest.trim_start();
        }
    }
    if let Some(rest) = s.strip_prefix("function") {
        return !rest.starts_with(is_id_char);
    }
    let rest = if s.starts_with('(') {
        let mut depth = 0usize;
        let mut end = None;
        for (i, c) in s.char_indices() {
            match c {
                '(' => depth += 1,
                ')' => {
                    depth -= 1;
                    if depth == 0 {
                        end = Some(i);
                        break;
                    }
                }
                _ => {}
            }
        }
        match end {
            Some(e) => &s[e + 1..],
            None => return false,
        }
    } else {
        let n = s.find(|c: char| !is_id_char(c)).unwrap_or(s.len());
        if n == 0 || !s.starts_with(is_id_start) {
            return false;
        }
        &s[n..]
    };
    rest.trim_start().starts_with("=>")
}

fn is_id_start(c: char) -> bool {
    c.is_alphabetic() || c == '_' || c == '$'
}

fn is_id_char(c: char) -> bool {
    c.is_alphanumeric() || c == '_' || c == '$'
}

impl<'n, 'a> Rewriter<'n, 'a> {
    fn peek_sig(&self, from: usize) -> Option<(usize, char)> {
        let mut k = from;
        while k < self.c.len() {
            if !self.c[k].is_whitespace() {
                return Some((k, self.c[k]));
            }
            k += 1;
        }
        None
    }

    fn arrow_at(&self, from: usize) -> bool {
        matches!(self.peek_sig(from), Some((k, '=')) if self.c.get(k + 1) == Some(&'>'))
    }

    fn mark(&mut self, ch: char) {
        self.prev = Some(ch);
        self.prev_word = None;
    }

    /// Copies source code until the end, or (when `in_template`) until the `}` that closes
    /// a template literal's `${`.
    fn code(&mut self, in_template: bool) {
        let base = self.stack.len();
        while self.i < self.c.len() {
            let ch = self.c[self.i];
            match ch {
                '\'' | '"' => self.string(ch),
                '`' => self.template(),
                c if c.is_whitespace() => {
                    self.out.push(c);
                    self.i += 1;
                }
                c if c.is_ascii_digit() => self.number(),
                c if is_id_start(c) => self.identifier(),
                '(' | '[' | '{' => {
                    let br = match ch {
                        '(' => {
                            self.arrow_params();
                            Br::Paren
                        }
                        '[' => Br::Square,
                        _ => self.brace_kind(),
                    };
                    if br == Br::Block {
                        let depth = self.stack.len();
                        if let Some(a) = self.arrows.last_mut() {
                            if a.body && !a.block && a.depth == depth && self.prev == Some('>') {
                                a.block = true;
                            }
                        }
                    }
                    self.stack.push(br);
                    self.out.push(ch);
                    self.i += 1;
                    self.mark(ch);
                }
                ')' | ']' | '}' => {
                    if ch == '}' && in_template && self.stack.len() == base {
                        self.out.push('}');
                        self.i += 1;
                        return;
                    }
                    // An arrow with an expression body ends at the enclosing bracket.
                    self.end_arrows();
                    self.stack.pop();
                    self.out.push(ch);
                    self.i += 1;
                    self.mark(ch);
                    // An arrow with a block body ends with its block.
                    let depth = self.stack.len();
                    while let Some(a) = self.arrows.last() {
                        if a.block && a.depth == depth {
                            self.arrows.pop();
                        } else {
                            break;
                        }
                    }
                }
                ',' | ';' => {
                    self.end_arrows();
                    self.out.push(ch);
                    self.i += 1;
                    self.mark(ch);
                }
                '=' if self.c.get(self.i + 1) == Some(&'>') => {
                    if let Some(a) = self.arrows.last_mut() {
                        if a.depth == self.stack.len() {
                            a.body = true;
                        }
                    }
                    self.out.push_str("=>");
                    self.i += 2;
                    self.mark('>');
                }
                _ => {
                    self.out.push(ch);
                    self.i += 1;
                    self.mark(ch);
                }
            }
        }
    }

    /// Ends arrow functions with expression bodies at the current depth: at a `,`/`;` there,
    /// or at the bracket that encloses them.
    fn end_arrows(&mut self) {
        let depth = self.stack.len();
        while let Some(a) = self.arrows.last() {
            if a.body && !a.block && a.depth >= depth {
                self.arrows.pop();
            } else {
                break;
            }
        }
    }

    fn brace_kind(&self) -> Br {
        match self.prev {
            Some(')') | Some(';') => Br::Block,
            Some('>') => Br::Block, // `=> {`
            Some('{') if self.stack.last() == Some(&Br::Block) => Br::Block,
            Some('}') if self.stack.last().map_or(false, |b| *b == Br::Block) => Br::Block,
            _ => match self.prev_word.as_deref() {
                Some("else") | Some("do") | Some("try") | Some("finally") => Br::Block,
                _ => Br::Object,
            },
        }
    }

    /// At `(`: when the group is an arrow function's parameter list, records its names.
    fn arrow_params(&mut self) {
        // Find the matching `)`, skipping strings.
        let mut depth = 0usize;
        let mut k = self.i;
        while k < self.c.len() {
            match self.c[k] {
                '(' | '[' | '{' => depth += 1,
                ')' | ']' | '}' => {
                    depth -= 1;
                    if depth == 0 {
                        break;
                    }
                }
                q @ ('\'' | '"' | '`') => {
                    k += 1;
                    while k < self.c.len() && self.c[k] != q {
                        if self.c[k] == '\\' {
                            k += 1;
                        }
                        k += 1;
                    }
                }
                _ => {}
            }
            k += 1;
        }
        if k >= self.c.len() || !self.arrow_at(k + 1) {
            return;
        }
        // Binding names: identifiers not after `.` and not followed by `:` (a destructuring
        // key or a TypeScript annotation's name side is kept; types become harmless locals).
        let mut names = Vec::new();
        let mut j = self.i + 1;
        while j < k {
            let ch = self.c[j];
            if is_id_start(ch) && (j == 0 || !is_id_char(self.c[j - 1])) {
                let s = j;
                while j < k && is_id_char(self.c[j]) {
                    j += 1;
                }
                let after_dot = s > 0 && self.c[s - 1] == '.' && !(s >= 3 && self.c[s - 3..s] == ['.', '.', '.']);
                let key = matches!(self.peek_sig(j), Some((_, ':')));
                if !after_dot && !key {
                    names.push(self.c[s..j].iter().collect());
                }
                continue;
            }
            j += 1;
        }
        self.arrows.push(ArrowScope { names, depth: self.stack.len(), body: false, block: false });
    }

    fn bound(&self, id: &str) -> bool {
        self.arrows.iter().any(|a| a.names.iter().any(|n| n == id))
            || self.declared.iter().any(|n| n == id)
            || self.names.extra.contains(&id)
    }

    fn identifier(&mut self) {
        let start = self.i;
        let mut j = self.i;
        while j < self.c.len() && is_id_char(self.c[j]) {
            j += 1;
        }
        let id: String = self.c[start..j].iter().collect();
        self.i = j;

        let spread = start >= 3 && self.c[start - 3..start] == ['.', '.', '.'];
        let member = self.prev == Some('.') && !spread;
        let next = self.peek_sig(j);
        let in_object_key_position = self.stack.last() == Some(&Br::Object)
            && matches!(self.prev, Some('{') | Some(','))
            && self.prev_word.is_none();

        // `x => ...`: a single arrow parameter.
        if !member && self.arrow_at(j) {
            self.arrows.push(ArrowScope { names: vec![id.clone()], depth: self.stack.len(), body: false, block: false });
            self.out.push_str(&id);
            self.prev = Some('x');
            self.prev_word = Some(id);
            return;
        }

        if member {
            self.out.push_str(&id);
        } else if in_object_key_position && matches!(next, Some((_, ':')) | Some((_, '('))) {
            // `{ key: value }` or a method `{ key() {} }`.
            self.out.push_str(&id);
        } else if in_object_key_position && matches!(next, Some((_, ',')) | Some((_, '}'))) {
            // Shorthand `{ name }` reads `name`.
            let value = self.reference(&id, false);
            if value == id {
                self.out.push_str(&id);
            } else {
                self.out.push_str(&id);
                self.out.push_str(": ");
                self.out.push_str(&value);
            }
        } else if JS_GLOBALS.contains(id.as_str()) || self.names.globals.contains(&id.as_str()) {
            self.out.push_str(&id);
            if matches!(id.as_str(), "let" | "const" | "var") {
                // A handler declaring its own variable: the next name is local from here on.
                if let Some((k, c)) = self.peek_sig(self.i) {
                    if is_id_start(c) {
                        let mut e = k;
                        while e < self.c.len() && is_id_char(self.c[e]) {
                            e += 1;
                        }
                        self.declared.push(self.c[k..e].iter().collect());
                    }
                }
            }
            if id == "as" || id == "satisfies" {
                // TypeScript: the type name after it is copied as written.
                if let Some((k, c)) = self.peek_sig(self.i) {
                    if is_id_start(c) {
                        let mut e = k;
                        while e < self.c.len() && (is_id_char(self.c[e]) || self.c[e] == '.') {
                            e += 1;
                        }
                        let s: String = self.c[self.i..e].iter().collect();
                        self.out.push_str(&s);
                        self.i = e;
                    }
                }
            }
        } else {
            let called = matches!(next, Some((_, '(')));
            if self.names.ssr && called && (self.names.is_local)(&id) && !self.bound(&id) {
                // Loop items are plain values in SSR: `row()` reads the item itself.
                if let Some((k, _)) = next {
                    if let Some((k2, ')')) = self.peek_sig(k + 1) {
                        self.out.push_str(&id);
                        self.i = k2 + 1;
                        self.prev = Some(')');
                        self.prev_word = None;
                        return;
                    }
                }
            }
            let value = self.reference(&id, called);
            self.out.push_str(&value);
        }
        self.prev = Some('x');
        self.prev_word = Some(id);
    }

    /// The code that reads the name `id`.
    fn reference(&self, id: &str, called: bool) -> String {
        if self.bound(id) {
            return id.to_string();
        }
        if JS_GLOBALS.contains(id) || self.names.globals.contains(&id) {
            return id.to_string();
        }
        if (self.names.is_local)(id) {
            // A loop item already called as `row()` is left as written.
            if !self.names.ssr && !called && (self.names.is_item)(id) {
                return format!("{}()", id);
            }
            return id.to_string();
        }
        if self.names.ssr && !called {
            format!("ssrVal(_ctx.{})", id)
        } else {
            format!("_ctx.{}", id)
        }
    }

    fn number(&mut self) {
        let start = self.i;
        let hex = matches!(self.c.get(start + 1), Some('x') | Some('X'));
        while self.i < self.c.len() {
            let ch = self.c[self.i];
            let exp_sign = (ch == '+' || ch == '-')
                && !hex
                && matches!(self.c.get(self.i - 1), Some('e') | Some('E'));
            if is_id_char(ch) || ch == '.' || exp_sign {
                self.out.push(ch);
                self.i += 1;
            } else {
                break;
            }
        }
        self.mark('0');
    }

    fn string(&mut self, quote: char) {
        self.out.push(quote);
        self.i += 1;
        while self.i < self.c.len() {
            let ch = self.c[self.i];
            self.out.push(ch);
            self.i += 1;
            if ch == '\\' {
                if let Some(&n) = self.c.get(self.i) {
                    self.out.push(n);
                    self.i += 1;
                }
            } else if ch == quote {
                break;
            }
        }
        self.mark(quote);
    }

    fn template(&mut self) {
        self.out.push('`');
        self.i += 1;
        while self.i < self.c.len() {
            let ch = self.c[self.i];
            if ch == '\\' {
                self.out.push(ch);
                self.i += 1;
                if let Some(&n) = self.c.get(self.i) {
                    self.out.push(n);
                    self.i += 1;
                }
            } else if ch == '`' {
                self.out.push(ch);
                self.i += 1;
                break;
            } else if ch == '$' && self.c.get(self.i + 1) == Some(&'{') {
                self.out.push_str("${");
                self.i += 2;
                self.prev = Some('{');
                self.prev_word = None;
                let saved = std::mem::take(&mut self.stack);
                self.code(true);
                self.stack = saved;
            } else {
                self.out.push(ch);
                self.i += 1;
            }
        }
        self.mark('`');
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn client(expr: &str, locals: &[&str], items: &[&str]) -> String {
        let is_local = |id: &str| locals.contains(&id);
        let is_item = |id: &str| items.contains(&id);
        rewrite(expr, &Names { is_local: &is_local, is_item: &is_item, ssr: false, extra: &[], globals: &[] })
    }

    fn ssr(expr: &str, locals: &[&str]) -> String {
        let is_local = |id: &str| locals.contains(&id);
        let no = |_: &str| false;
        rewrite(expr, &Names { is_local: &is_local, is_item: &no, ssr: true, extra: &[], globals: &["ssrVal"] })
    }

    #[test]
    fn ternary_branches_are_scoped() {
        assert_eq!(client("on ? cls : other", &[], &[]), "_ctx.on ? _ctx.cls : _ctx.other");
        assert_eq!(client("a?b:c", &[], &[]), "_ctx.a?_ctx.b:_ctx.c");
        assert_eq!(client("a ? b.c : d?.e", &[], &[]), "_ctx.a ? _ctx.b.c : _ctx.d?.e");
    }

    #[test]
    fn strings_are_left_alone() {
        assert_eq!(client("'hello ' + name", &[], &[]), "'hello ' + _ctx.name");
        assert_eq!(client(r#""it's" + x"#, &[], &[]), r#""it's" + _ctx.x"#);
        assert_eq!(client(r"'a\'b' + x", &[], &[]), r"'a\'b' + _ctx.x");
    }

    #[test]
    fn template_literals_rewrite_only_their_expressions() {
        assert_eq!(client("`n-${name}`", &[], &[]), "`n-${_ctx.name}`");
        assert_eq!(client("`${a ? `x${b}` : 'y'}!`", &[], &[]), "`${_ctx.a ? `x${_ctx.b}` : 'y'}!`");
        assert_eq!(client("`${ {a: b}.a }`", &[], &[]), "`${ {a: _ctx.b}.a }`");
    }

    #[test]
    fn object_keys_and_shorthand() {
        assert_eq!(client("{ on: flag, off }", &[], &[]), "{ on: _ctx.flag, off: _ctx.off }");
        assert_eq!(client("{ a: x ? y : z }", &[], &[]), "{ a: _ctx.x ? _ctx.y : _ctx.z }");
        assert_eq!(client("{ 'is-on': on, [key]: v }", &[], &[]), "{ 'is-on': _ctx.on, [_ctx.key]: _ctx.v }");
        assert_eq!(client("{ row }", &["row"], &["row"]), "{ row: row() }");
        assert_eq!(client("{ i }", &["i"], &[]), "{ i }");
        assert_eq!(client("{ ...rest, a: 1 }", &[], &[]), "{ ..._ctx.rest, a: 1 }");
    }

    #[test]
    fn written_out_ctx_mixes_with_bare_names() {
        assert_eq!(
            client("_ctx.isSelected(row.id) ? 'a' : danger", &["row"], &["row"]),
            "_ctx.isSelected(row().id) ? 'a' : _ctx.danger"
        );
    }

    #[test]
    fn loop_items() {
        assert_eq!(client("row.id + row().x", &["row"], &["row"]), "row().id + row().x");
        assert_eq!(client("i + 1", &["i"], &[]), "i + 1");
    }

    #[test]
    fn arrow_parameters_are_local_to_their_function() {
        assert_eq!(client("items.filter(x => x.done).length", &[], &[]), "_ctx.items.filter(x => x.done).length");
        assert_eq!(client("list.map((a, b) => a + b + c)", &[], &[]), "_ctx.list.map((a, b) => a + b + _ctx.c)");
        assert_eq!(client("f(x => x, x)", &[], &[]), "_ctx.f(x => x, _ctx.x)");
        assert_eq!(client("f((x) => { return x }, x)", &[], &[]), "_ctx.f((x) => { return x }, _ctx.x)");
        assert_eq!(client("f(({ a: b }) => b + a)", &[], &[]), "_ctx.f(({ a: b }) => b + _ctx.a)");
        assert_eq!(client("(a + b) * c", &[], &[]), "(_ctx.a + _ctx.b) * _ctx.c");
        assert_eq!(client("f(x => ({ x }))", &[], &[]), "_ctx.f(x => ({ x }))");
    }

    #[test]
    fn handler_statements() {
        let is_local = |id: &str| id == "row";
        let is_item = |id: &str| id == "row";
        let names = Names { is_local: &is_local, is_item: &is_item, ssr: false, extra: &["$event"], globals: &[] };
        assert_eq!(rewrite("count(count() + 1)", &names), "_ctx.count(_ctx.count() + 1)");
        assert_eq!(rewrite("pick(row.id, $event)", &names), "_ctx.pick(row().id, $event)");
        assert_eq!(rewrite("const v = $event.target.value; set(v)", &names), "const v = $event.target.value; _ctx.set(v)");
        assert_eq!(rewrite("if (ok) { go() } else { stop() }", &names), "if (_ctx.ok) { _ctx.go() } else { _ctx.stop() }");
    }

    #[test]
    fn numbers_and_typescript() {
        assert_eq!(client("1e5 + 0xff + 1.5 + n", &[], &[]), "1e5 + 0xff + 1.5 + _ctx.n");
        assert_eq!(client("x as Foo", &[], &[]), "_ctx.x as Foo");
        assert_eq!(client("Math.max(a, 2)", &[], &[]), "Math.max(_ctx.a, 2)");
        assert_eq!(client("typeof x === 'string'", &[], &[]), "typeof _ctx.x === 'string'");
    }

    #[test]
    fn function_expressions() {
        for f in ["() => go()", "e => go(e)", "(e, x) => go(e)", "async () => go()", "async e => go(e)", "function () { go() }", "function named(e) {}"] {
            assert!(is_function_expression(f), "{f}");
        }
        for f in ["go()", "go", "row.select", "(a + b)", "asyncThing()", "functional(x)", "a ? b : c", "x >= 1"] {
            assert!(!is_function_expression(f), "{f}");
        }
    }

    #[test]
    fn ssr_reads_values_and_calls_functions() {
        assert_eq!(ssr("count() + n", &[]), "_ctx.count() + ssrVal(_ctx.n)");
        assert_eq!(ssr("row().label + row.id", &["row"]), "row.label + row.id");
        assert_eq!(ssr("{ on: flag }", &[]), "{ on: ssrVal(_ctx.flag) }");
        assert_eq!(ssr("isSelected(row.id) ? 'a' : ''", &["row"]), "_ctx.isSelected(row.id) ? 'a' : ''");
    }
}
