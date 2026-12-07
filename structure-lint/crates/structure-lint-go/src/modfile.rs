#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReplaceRule {
    pub old_path: String,
    pub old_version: Option<String>,
    pub new_path: String,
    pub new_version: Option<String>,
    pub is_local: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RequireRule {
    pub path: String,
    pub version: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct GoModFile {
    pub module_path: String,
    pub requires: Vec<RequireRule>,
    pub replaces: Vec<ReplaceRule>,
    pub ignores: Vec<String>,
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
        apply_go_mod_directive(&kw, &args, path_label, &mut out)?;
    }
    if out.module_path.is_empty() {
        return Err(format!("{path_label}: missing `module` directive"));
    }
    Ok(out)
}

fn apply_go_mod_directive(
    kw: &str,
    args: &[String],
    path_label: &str,
    out: &mut GoModFile,
) -> Result<(), String> {
    match kw {
        "module" => {
            if !out.module_path.is_empty() {
                return Err(format!("{path_label}: duplicate `module` directive"));
            }
            if args.len() != 1 || args[0].is_empty() {
                return Err(format!("{path_label}: invalid `module` directive"));
            }
            out.module_path = args[0].clone();
        }
        "require" => {
            if args.len() != 2 || args[0].is_empty() || args[1].is_empty() {
                return Err(format!(
                    "{path_label}: `require` directive expects exact `<module> <version>`"
                ));
            }
            out.requires.push(RequireRule {
                path: args[0].clone(),
                version: args[1].clone(),
            });
        }
        "replace" => {
            out.replaces.push(parse_replace_args(args, path_label)?);
        }
        "ignore" => {
            if args.len() != 1 || args[0].is_empty() {
                return Err(format!("{path_label}: invalid `ignore` directive"));
            }
            out.ignores.push(args[0].clone());
        }
        "go" | "toolchain" | "exclude" | "retract" | "godebug" | "tool" => {}
        _ => {}
    }
    Ok(())
}

pub fn parse_go_work(content: &str, path_label: &str) -> Result<GoWorkFile, String> {
    let mut out = GoWorkFile::default();
    let directives = tokenize_directives(content, path_label)?;
    for (kw, args) in directives {
        match kw.as_str() {
            "use" => {
                if args.len() != 1 || args[0].is_empty() {
                    return Err(format!("{path_label}: invalid `use` directive"));
                }
                out.uses.push(args[0].clone());
            }
            "replace" => {
                out.replaces.push(parse_replace_args(&args, path_label)?);
            }
            "go" | "toolchain" | "godebug" => {}
            _ => {}
        }
    }
    Ok(out)
}

fn parse_replace_args(args: &[String], path_label: &str) -> Result<ReplaceRule, String> {
    let Some(arrow) = args.iter().position(|tok| tok == "=>") else {
        return Err(format!(
            "{path_label}: invalid replace directive missing `=>`"
        ));
    };
    if arrow == 0 || arrow > 2 || arrow + 1 >= args.len() || arrow + 3 < args.len() {
        return Err(format!("{path_label}: invalid replace directive"));
    }
    let old_path = args[0].clone();
    let old_version = if arrow == 2 {
        Some(args[1].clone())
    } else {
        None
    };
    let new_path = args[arrow + 1].clone();
    let new_version = args.get(arrow + 2).cloned();
    let is_local = new_version.is_none()
        || new_path.starts_with("./")
        || new_path.starts_with("../")
        || new_path.starts_with('/');
    Ok(ReplaceRule {
        old_path,
        old_version,
        new_path,
        new_version,
        is_local,
    })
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
            handle_block_tokens(block_kw, tokens, &mut active_block, &mut directives);
            continue;
        }
        handle_top_level_tokens(tokens, &mut active_block, &mut directives);
    }

    if let Some(unclosed) = active_block {
        return Err(format!(
            "{path_label}: unclosed `{unclosed} (` block in modfile"
        ));
    }
    Ok(directives)
}

fn handle_block_tokens(
    block_kw: String,
    tokens: Vec<String>,
    active_block: &mut Option<String>,
    directives: &mut Vec<(String, Vec<String>)>,
) {
    if tokens.len() == 1 && tokens[0] == ")" {
        *active_block = None;
        return;
    }
    if tokens.last().is_some_and(|t| t == ")") {
        let args = tokens[..tokens.len() - 1].to_vec();
        if !args.is_empty() {
            directives.push((block_kw, args));
        }
        *active_block = None;
        return;
    }
    directives.push((block_kw, tokens));
}

fn handle_top_level_tokens(
    tokens: Vec<String>,
    active_block: &mut Option<String>,
    directives: &mut Vec<(String, Vec<String>)>,
) {
    if tokens.len() < 2 || tokens[1] != "(" {
        let kw = tokens[0].clone();
        directives.push((kw, tokens[1..].to_vec()));
        return;
    }
    let kw = tokens[0].clone();
    if tokens.last().is_some_and(|t| t == ")") {
        let inner = tokens[2..tokens.len() - 1].to_vec();
        if !inner.is_empty() {
            directives.push((kw, inner));
        }
        return;
    }
    *active_block = Some(kw);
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
            let (raw_bytes, next) = read_go_interpreted_bytes(line, i, path_label, line_no)?;
            let tok = String::from_utf8(raw_bytes).map_err(|_| {
                format!("{path_label}:{line_no}: string literal is not valid UTF-8")
            })?;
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

/// Decodes a Go string literal (`"..."` or `` `...` ``) into raw bytes without requiring UTF-8
/// (Go string literals allow arbitrary bytes via `\xHH` and `\OOO`).
pub fn decode_go_string_bytes(raw: &str, label: &str) -> Result<Vec<u8>, String> {
    if raw.starts_with('`') && raw.ends_with('`') && raw.len() >= 2 {
        return Ok(raw[1..raw.len() - 1].replace('\r', "").into_bytes());
    }
    if raw.starts_with('"') {
        let (bytes, end) = read_go_interpreted_bytes(raw, 0, label, 1)?;
        if end != raw.len() {
            return Err(format!("{label}: trailing characters after string literal"));
        }
        return Ok(bytes);
    }
    Ok(raw.as_bytes().to_vec())
}

/// Decodes a Go interpreted string literal (`"..."`) or raw string literal (`` `...` ``) as UTF-8.
pub fn decode_go_string_literal(raw: &str, label: &str) -> Result<String, String> {
    let bytes = decode_go_string_bytes(raw, label)?;
    String::from_utf8(bytes).map_err(|_| format!("{label}: string literal is not valid UTF-8"))
}

fn read_go_interpreted_bytes(
    line: &str,
    start: usize,
    path_label: &str,
    line_no: usize,
) -> Result<(Vec<u8>, usize), String> {
    let bytes = line.as_bytes();
    let mut i = start + 1;
    let mut out: Vec<u8> = Vec::new();
    while i < bytes.len() {
        let b = bytes[i];
        if b == b'"' {
            return Ok((out, i + 1));
        }
        if b == b'\\' {
            i = decode_go_escape(bytes, i + 1, path_label, line_no, &mut out)?;
            continue;
        }
        out.push(b);
        i += 1;
    }
    Err(format!(
        "{path_label}:{line_no}: unterminated string literal"
    ))
}

fn decode_go_escape(
    bytes: &[u8],
    pos: usize,
    path_label: &str,
    line_no: usize,
    out: &mut Vec<u8>,
) -> Result<usize, String> {
    let Some(&esc) = bytes.get(pos) else {
        return Err(format!("{path_label}:{line_no}: unterminated escape"));
    };
    match esc {
        b'a' => {
            out.push(0x07);
            Ok(pos + 1)
        }
        b'b' => {
            out.push(0x08);
            Ok(pos + 1)
        }
        b'f' => {
            out.push(0x0c);
            Ok(pos + 1)
        }
        b'n' => {
            out.push(b'\n');
            Ok(pos + 1)
        }
        b'r' => {
            out.push(b'\r');
            Ok(pos + 1)
        }
        b't' => {
            out.push(b'\t');
            Ok(pos + 1)
        }
        b'v' => {
            out.push(0x0b);
            Ok(pos + 1)
        }
        b'\\' => {
            out.push(b'\\');
            Ok(pos + 1)
        }
        b'"' => {
            out.push(b'"');
            Ok(pos + 1)
        }
        b'x' => {
            let val = parse_hex_u32(bytes, pos + 1, 2, path_label, line_no)?;
            out.push(val as u8);
            Ok(pos + 3)
        }
        b'u' => {
            let val = parse_hex_u32(bytes, pos + 1, 4, path_label, line_no)?;
            push_unicode_scalar(val, path_label, line_no, out)?;
            Ok(pos + 5)
        }
        b'U' => {
            let val = parse_hex_u32(bytes, pos + 1, 8, path_label, line_no)?;
            push_unicode_scalar(val, path_label, line_no, out)?;
            Ok(pos + 9)
        }
        b'0'..=b'7' => {
            let val = parse_octal_u8(bytes, pos, path_label, line_no)?;
            out.push(val);
            Ok(pos + 3)
        }
        _ => Err(format!(
            "{path_label}:{line_no}: unknown Go escape sequence \\{}",
            esc as char
        )),
    }
}

fn parse_hex_u32(
    bytes: &[u8],
    start: usize,
    digits: usize,
    path_label: &str,
    line_no: usize,
) -> Result<u32, String> {
    let slice = bytes
        .get(start..start + digits)
        .ok_or_else(|| format!("{path_label}:{line_no}: truncated hex escape"))?;
    let text = std::str::from_utf8(slice)
        .map_err(|_| format!("{path_label}:{line_no}: invalid hex escape"))?;
    u32::from_str_radix(text, 16)
        .map_err(|_| format!("{path_label}:{line_no}: invalid hex escape \"{text}\""))
}

fn parse_octal_u8(
    bytes: &[u8],
    start: usize,
    path_label: &str,
    line_no: usize,
) -> Result<u8, String> {
    let slice = bytes
        .get(start..start + 3)
        .ok_or_else(|| format!("{path_label}:{line_no}: truncated octal escape"))?;
    let text = std::str::from_utf8(slice)
        .map_err(|_| format!("{path_label}:{line_no}: invalid octal escape"))?;
    let val = u32::from_str_radix(text, 8)
        .map_err(|_| format!("{path_label}:{line_no}: invalid octal escape \"{text}\""))?;
    u8::try_from(val)
        .map_err(|_| format!("{path_label}:{line_no}: octal escape exceeds 255: \\{text}"))
}

fn push_unicode_scalar(
    val: u32,
    path_label: &str,
    line_no: usize,
    out: &mut Vec<u8>,
) -> Result<(), String> {
    let ch = char::from_u32(val)
        .ok_or_else(|| format!("{path_label}:{line_no}: invalid unicode escape U+{val:04X}"))?;
    let mut buf = [0u8; 4];
    out.extend_from_slice(ch.encode_utf8(&mut buf).as_bytes());
    Ok(())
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
    Ok((rest[..end].replace('\r', ""), start + 1 + end + 1))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_modern_go_mod_with_replace_ignore_and_tool() {
        let src = r#"
module github.com/shaul/mesh

go 1.27.4

ignore ./ignored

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
        assert_eq!(parsed.requires[0].version, "v2.0.3");
        assert_eq!(parsed.ignores, vec!["./ignored"]);
        assert_eq!(parsed.replaces.len(), 3);
        assert!(parsed.replaces[0].is_local);
        assert_eq!(parsed.replaces[0].old_version, None);
        assert_eq!(parsed.replaces[1].old_version.as_deref(), Some("v1.0.0"));
        assert!(!parsed.replaces[2].is_local);

        assert!(parse_go_mod("module example.com/bad\nrequire\n", "go.mod").is_err());
        assert!(
            parse_go_mod(
                "module example.com/bad\nrequire example.com/x v1.0.0 extra\n",
                "go.mod"
            )
            .is_err()
        );
        assert!(parse_go_mod("module example.com/a\nmodule example.com/b\n", "go.mod").is_err());
    }

    #[test]
    fn parses_go_work_use_with_escapes_and_raw_bytes() {
        let src = r#"
go 1.26.0

use (
    ./app
    "./space\x20name"
)

replace example.com/ext => ./third_party/ext
"#;
        let parsed = parse_go_work(src, "go.work").expect("parse go.work");
        assert_eq!(parsed.uses, vec!["./app", "./space name"]);
        assert_eq!(parsed.replaces.len(), 1);
        assert!(parsed.replaces[0].is_local);

        assert_eq!(
            decode_go_string_literal(r#""example.com/dem\x6f/util""#, "import").unwrap(),
            "example.com/demo/util"
        );
        assert_eq!(
            decode_go_string_bytes(r#""\xff""#, "tag").unwrap(),
            decode_go_string_bytes(r#""\377""#, "tag").unwrap()
        );
    }
}
