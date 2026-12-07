#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReplaceRule {
    pub old_path: String,
    pub new_path: String,
    pub is_local: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct GoModFile {
    pub module_path: String,
    pub requires: Vec<String>,
    pub replaces: Vec<ReplaceRule>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct GoWorkFile {
    pub uses: Vec<String>,
    pub replaces: Vec<ReplaceRule>,
}

pub fn parse_go_mod(content: &str, path_label: &str) -> Result<GoModFile, String> {
    let mut out = GoModFile::default();
    let directives = tokenize_directives(content, path_label)?;
    for (kw, args) in directives {
        match kw.as_str() {
            "module" => {
                let first = args
                    .first()
                    .ok_or_else(|| format!("{path_label}: module directive missing path"))?;
                out.module_path = first.clone();
            }
            "require" => {
                if let Some(first) = args.first() {
                    out.requires.push(first.clone());
                }
            }
            "replace" => {
                if let Some(rule) = parse_replace_args(&args, path_label)? {
                    out.replaces.push(rule);
                }
            }
            "go" | "toolchain" | "exclude" | "retract" | "godebug" | "tool" | "ignore" => {}
            _ => {}
        }
    }
    if out.module_path.is_empty() {
        return Err(format!("{path_label}: missing `module` directive"));
    }
    Ok(out)
}

pub fn parse_go_work(content: &str, path_label: &str) -> Result<GoWorkFile, String> {
    let mut out = GoWorkFile::default();
    let directives = tokenize_directives(content, path_label)?;
    for (kw, args) in directives {
        match kw.as_str() {
            "use" => {
                if let Some(first) = args.first() {
                    out.uses.push(first.clone());
                }
            }
            "replace" => {
                if let Some(rule) = parse_replace_args(&args, path_label)? {
                    out.replaces.push(rule);
                }
            }
            "go" | "toolchain" | "godebug" => {}
            _ => {}
        }
    }
    Ok(out)
}

fn parse_replace_args(args: &[String], path_label: &str) -> Result<Option<ReplaceRule>, String> {
    let Some(arrow) = args.iter().position(|tok| tok == "=>") else {
        return Err(format!(
            "{path_label}: invalid replace directive missing `=>`"
        ));
    };
    if arrow == 0 || arrow + 1 >= args.len() {
        return Err(format!("{path_label}: incomplete replace directive"));
    }
    let old_path = args[0].clone();
    let new_path = args[arrow + 1].clone();
    // In Go modfile syntax, a replacement target without a version after it (or starting with ./ ../ /)
    // is a local filesystem path replacement.
    let has_new_version = arrow + 2 < args.len();
    let is_local = !has_new_version
        || new_path.starts_with("./")
        || new_path.starts_with("../")
        || new_path.starts_with('/');
    Ok(Some(ReplaceRule {
        old_path,
        new_path,
        is_local,
    }))
}

fn tokenize_directives(
    content: &str,
    path_label: &str,
) -> Result<Vec<(String, Vec<String>)>, String> {
    let mut directives = Vec::new();
    let mut active_block: Option<String> = None;

    for (line_idx, raw_line) in content.lines().enumerate() {
        let tokens = tokenize_line(raw_line, path_label, line_idx + 1)?;
        if tokens.is_empty() {
            continue;
        }
        if let Some(block_kw) = active_block.clone() {
            if tokens.len() == 1 && tokens[0] == ")" {
                active_block = None;
                continue;
            }
            if let Some(last) = tokens.last()
                && last == ")"
            {
                let args = tokens[..tokens.len() - 1].to_vec();
                if !args.is_empty() {
                    directives.push((block_kw, args));
                }
                active_block = None;
                continue;
            }
            directives.push((block_kw, tokens));
            continue;
        }
        if tokens.len() >= 2 && tokens[1] == "(" {
            let kw = tokens[0].clone();
            if tokens.last().is_some_and(|t| t == ")") {
                let inner = tokens[2..tokens.len() - 1].to_vec();
                if !inner.is_empty() {
                    directives.push((kw, inner));
                }
            } else {
                active_block = Some(kw);
            }
            continue;
        }
        let kw = tokens[0].clone();
        directives.push((kw, tokens[1..].to_vec()));
    }

    if let Some(unclosed) = active_block {
        return Err(format!(
            "{path_label}: unclosed `{unclosed} (` block in modfile"
        ));
    }
    Ok(directives)
}

fn tokenize_line(line: &str, path_label: &str, line_no: usize) -> Result<Vec<String>, String> {
    let bytes = line.as_bytes();
    let mut i = 0;
    let mut out = Vec::new();

    while i < bytes.len() {
        let b = bytes[i];
        if b.is_ascii_whitespace() {
            i += 1;
            continue;
        }
        if b == b'/' && bytes.get(i + 1) == Some(&b'/') {
            break;
        }
        if b == b'(' || b == b')' {
            out.push((b as char).to_string());
            i += 1;
            continue;
        }
        if b == b'"' {
            let (tok, next) = read_quoted(line, i, path_label, line_no)?;
            out.push(tok);
            i = next;
            continue;
        }
        if b == b'`' {
            let (tok, next) = read_raw_quoted(line, i, path_label, line_no)?;
            out.push(tok);
            i = next;
            continue;
        }
        let start = i;
        while i < bytes.len()
            && !bytes[i].is_ascii_whitespace()
            && bytes[i] != b'('
            && bytes[i] != b')'
            && !(bytes[i] == b'/' && bytes.get(i + 1) == Some(&b'/'))
        {
            i += 1;
        }
        out.push(line[start..i].to_string());
    }

    Ok(out)
}

fn read_quoted(
    line: &str,
    start: usize,
    path_label: &str,
    line_no: usize,
) -> Result<(String, usize), String> {
    let mut out = String::new();
    let mut chars = line[start + 1..].char_indices();
    while let Some((off, ch)) = chars.next() {
        if ch == '\\' {
            let Some((_, escaped)) = chars.next() else {
                return Err(format!("{path_label}:{line_no}: unterminated escape"));
            };
            out.push(escaped);
            continue;
        }
        if ch == '"' {
            return Ok((out, start + 1 + off + 1));
        }
        out.push(ch);
    }
    Err(format!(
        "{path_label}:{line_no}: unterminated string literal"
    ))
}

fn read_raw_quoted(
    line: &str,
    start: usize,
    path_label: &str,
    line_no: usize,
) -> Result<(String, usize), String> {
    let rest = &line[start + 1..];
    let Some(end) = rest.find('`') else {
        return Err(format!("{path_label}:{line_no}: unterminated raw string"));
    };
    Ok((rest[..end].to_string(), start + 1 + end + 1))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_modern_go_mod_with_replace_and_tool() {
        let src = r#"
module github.com/shaul/mesh

go 1.27.4

replace charm.land/wish/v2 => ./third_party/wish
replace (
    github.com/pkg/sftp v1.0.0 => ./third_party/sftp
    example.com/a => example.com/b v1.2.3
)

require (
    charm.land/wish/v2 v2.0.3
    github.com/spf13/cobra v1.10.2 // indirect
)

tool github.com/ShaulLavo/standards/go/cmd/checkgate
"#;
        let parsed = parse_go_mod(src, "go.mod").expect("parse go.mod");
        assert_eq!(parsed.module_path, "github.com/shaul/mesh");
        assert_eq!(parsed.requires.len(), 2);
        assert_eq!(parsed.replaces.len(), 3);
        assert!(parsed.replaces[0].is_local);
        assert_eq!(parsed.replaces[0].new_path, "./third_party/wish");
        assert!(parsed.replaces[1].is_local);
        assert!(!parsed.replaces[2].is_local);
    }

    #[test]
    fn parses_go_work_use_and_replace() {
        let src = r#"
go 1.26.0

use (
    ./app
    "./shared"
)

replace example.com/ext => ./third_party/ext
"#;
        let parsed = parse_go_work(src, "go.work").expect("parse go.work");
        assert_eq!(parsed.uses, vec!["./app", "./shared"]);
        assert_eq!(parsed.replaces.len(), 1);
        assert!(parsed.replaces[0].is_local);
    }
}
