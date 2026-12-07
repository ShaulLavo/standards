use crate::syslist::GoTarget;

#[derive(Debug, Clone, PartialEq, Eq)]
enum Expr {
    Tag(String),
    Not(Box<Expr>),
    And(Box<Expr>, Box<Expr>),
    Or(Box<Expr>, Box<Expr>),
}

impl Expr {
    fn eval(&self, target: &GoTarget) -> bool {
        match self {
            Expr::Tag(tag) => target.match_tag(tag),
            Expr::Not(inner) => !inner.eval(target),
            Expr::And(lhs, rhs) => lhs.eval(target) && rhs.eval(target),
            Expr::Or(lhs, rhs) => lhs.eval(target) || rhs.eval(target),
        }
    }
}

/// Evaluates `//go:build` and legacy `// +build` headers according to `go/build.Context.shouldBuild`.
/// Returns `Err` on duplicate or malformed `//go:build` directives so scans fail closed.
pub fn should_build(source: &str, target: &GoTarget) -> Result<bool, String> {
    let source = source.strip_prefix('\u{feff}').unwrap_or(source);
    let header = parse_file_header(source)?;
    if let Some(go_build_line) = header.go_build {
        let expr = parse_go_build_line(go_build_line)?;
        return Ok(expr.eval(target));
    }
    eval_plus_build_lines(header.plus_build_prefix, target)
}

struct FileHeader<'a> {
    plus_build_prefix: &'a str,
    go_build: Option<&'a str>,
}

fn parse_file_header(source: &str) -> Result<FileHeader<'_>, String> {
    let bytes = source.as_bytes();
    let mut pos = 0;
    let mut end = 0;
    let mut ended = false;
    let mut in_block = false;
    let mut go_build: Option<&str> = None;

    while pos < bytes.len() {
        let line_start = pos;
        let line_end = match memchr_newline(bytes, pos) {
            Some(nl) => {
                pos = nl + 1;
                nl
            }
            None => {
                pos = bytes.len();
                bytes.len()
            }
        };
        let line = source[line_start..line_end].trim();
        if line.is_empty() && !ended {
            end = pos;
            continue;
        }
        if !line.starts_with("//") {
            ended = true;
        }
        if !in_block && is_go_build_comment(line) {
            if go_build.is_some() {
                return Err("multiple //go:build comments in file header".to_string());
            }
            go_build = Some(line);
        }
        if !advance_comment_state(line, &mut in_block) {
            break;
        }
    }

    Ok(FileHeader {
        plus_build_prefix: &source[..end],
        go_build,
    })
}

fn memchr_newline(bytes: &[u8], start: usize) -> Option<usize> {
    bytes[start..]
        .iter()
        .position(|&b| b == b'\n')
        .map(|rel| start + rel)
}

fn advance_comment_state(mut line: &str, in_block: &mut bool) -> bool {
    while !line.is_empty() {
        if *in_block {
            let Some(idx) = line.find("*/") else {
                return true;
            };
            *in_block = false;
            line = line[idx + 2..].trim();
            continue;
        }
        if line.starts_with("//") {
            return true;
        }
        if let Some(rest) = line.strip_prefix("/*") {
            *in_block = true;
            line = rest.trim();
            continue;
        }
        return false;
    }
    true
}

fn is_go_build_comment(trimmed: &str) -> bool {
    let Some(rest) = trimmed.strip_prefix("//go:build") else {
        return false;
    };
    rest.is_empty() || rest.starts_with(' ') || rest.starts_with('\t')
}

fn is_plus_build_comment(trimmed: &str) -> bool {
    let Some(after_slash) = trimmed.strip_prefix("//") else {
        return false;
    };
    let after_ws = after_slash.trim_start_matches([' ', '\t']);
    let Some(rest) = after_ws.strip_prefix("+build") else {
        return false;
    };
    rest.is_empty() || rest.starts_with(' ') || rest.starts_with('\t')
}

fn eval_plus_build_lines(prefix: &str, target: &GoTarget) -> Result<bool, String> {
    let mut include = true;
    for raw_line in prefix.lines() {
        let line = raw_line.trim();
        if !is_plus_build_comment(line) {
            continue;
        }
        let body = line
            .trim_start_matches('/')
            .trim_start_matches([' ', '\t'])
            .trim_start_matches("+build")
            .trim();
        if !eval_plus_build_body(body, target) {
            include = false;
        }
    }
    Ok(include)
}

fn eval_plus_build_body(body: &str, target: &GoTarget) -> bool {
    let clauses: Vec<&str> = body.split_whitespace().collect();
    if clauses.is_empty() {
        // In Go's `go/build/constraint`, a bare `// +build` line has zero OR clauses and evaluates to false.
        return false;
    }
    clauses
        .into_iter()
        .any(|clause| eval_plus_build_and_clause(clause, target))
}

fn eval_plus_build_and_clause(clause: &str, target: &GoTarget) -> bool {
    clause.split(',').all(|atom| {
        if let Some(tag) = atom.strip_prefix('!') {
            !tag.is_empty() && !tag.starts_with('!') && !target.match_tag(tag)
        } else {
            !atom.is_empty() && target.match_tag(atom)
        }
    })
}

fn parse_go_build_line(line: &str) -> Result<Expr, String> {
    let body = line
        .strip_prefix("//go:build")
        .ok_or_else(|| format!("expected //go:build prefix in \"{line}\""))?;
    let mut parser = GoBuildParser::new(body);
    let expr = parser.parse_or()?;
    parser.skip_ws();
    if !parser.is_eof() {
        return Err(format!(
            "unexpected trailing token in //go:build expression: \"{}\"",
            parser.rest()
        ));
    }
    Ok(expr)
}

struct GoBuildParser<'a> {
    input: &'a str,
    pos: usize,
}

impl<'a> GoBuildParser<'a> {
    fn new(input: &'a str) -> Self {
        Self { input, pos: 0 }
    }

    fn rest(&self) -> &'a str {
        &self.input[self.pos..]
    }

    fn is_eof(&self) -> bool {
        self.pos >= self.input.len()
    }

    fn skip_ws(&mut self) {
        while let Some(b) = self.input.as_bytes().get(self.pos) {
            if *b == b' ' || *b == b'\t' || *b == b'\r' {
                self.pos += 1;
            } else {
                break;
            }
        }
    }

    fn parse_or(&mut self) -> Result<Expr, String> {
        let mut lhs = self.parse_and()?;
        loop {
            self.skip_ws();
            if !self.rest().starts_with("||") {
                return Ok(lhs);
            }
            self.pos += 2;
            let rhs = self.parse_and()?;
            lhs = Expr::Or(Box::new(lhs), Box::new(rhs));
        }
    }

    fn parse_and(&mut self) -> Result<Expr, String> {
        let mut lhs = self.parse_unary()?;
        loop {
            self.skip_ws();
            if !self.rest().starts_with("&&") {
                return Ok(lhs);
            }
            self.pos += 2;
            let rhs = self.parse_unary()?;
            lhs = Expr::And(Box::new(lhs), Box::new(rhs));
        }
    }

    fn parse_unary(&mut self) -> Result<Expr, String> {
        self.skip_ws();
        if self.rest().starts_with('!') {
            self.pos += 1;
            self.skip_ws();
            if self.rest().starts_with('!') {
                return Err("double negation '!!' is not valid in //go:build".to_string());
            }
            let inner = self.parse_primary()?;
            return Ok(Expr::Not(Box::new(inner)));
        }
        self.parse_primary()
    }

    fn parse_primary(&mut self) -> Result<Expr, String> {
        self.skip_ws();
        if self.rest().starts_with('(') {
            self.pos += 1;
            let inner = self.parse_or()?;
            self.skip_ws();
            if !self.rest().starts_with(')') {
                return Err("missing ')' in //go:build expression".to_string());
            }
            self.pos += 1;
            return Ok(inner);
        }
        let start = self.pos;
        for (offset, ch) in self.rest().char_indices() {
            if is_build_tag_char(ch) {
                self.pos = start + offset + ch.len_utf8();
            } else {
                break;
            }
        }
        if self.pos == start {
            return Err(format!(
                "expected build tag in //go:build near \"{}\"",
                self.rest()
            ));
        }
        Ok(Expr::Tag(self.input[start..self.pos].to_string()))
    }
}

fn is_build_tag_char(ch: char) -> bool {
    ch.is_alphanumeric() || ch == '_' || ch == '.'
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn evaluates_go_build_and_legacy_plus_build() {
        let linux = GoTarget::default();
        let darwin = GoTarget::from_config(Some("darwin/arm64"), &[]).unwrap();

        assert!(should_build("//go:build unix\n\npackage a\n", &linux).unwrap());
        assert!(!should_build("//go:build !unix\n\npackage a\n", &linux).unwrap());
        assert!(should_build("//go:build !windows\npackage a\n", &linux).unwrap());
        assert!(!should_build("//go:build mesh_integration\n\npackage a\n", &linux).unwrap());
        assert!(
            should_build(
                "//go:build (linux && amd64) || darwin\n\npackage a\n",
                &linux
            )
            .unwrap()
        );
        assert!(
            should_build(
                "//go:build (linux && amd64) || darwin\n\npackage a\n",
                &darwin
            )
            .unwrap()
        );

        // Legacy +build requires a blank line before `package`.
        assert!(!should_build("// +build windows\n\npackage a\n", &linux).unwrap());
        assert!(should_build("// +build windows\npackage a\n", &linux).unwrap());
        assert!(should_build("// +build linux,amd64 darwin\n\npackage a\n", &linux).unwrap());

        // //go:build takes precedence over // +build.
        assert!(
            should_build("//go:build linux\n// +build windows\n\npackage a\n", &linux).unwrap()
        );

        // Duplicate or malformed //go:build fails closed.
        assert!(should_build("//go:build linux\n//go:build amd64\n\npackage a\n", &linux).is_err());
        assert!(should_build("//go:build linux &&\n\npackage a\n", &linux).is_err());
        assert!(should_build("//go:build !!linux\n\npackage a\n", &linux).is_err());
    }
}
