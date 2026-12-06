use oxc_span::SourceType;
use structure_lint_core::engine::ScanError;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExtractedScript {
    pub code: String,
    pub source_type: SourceType,
}

pub fn is_sfc_path(path: &str) -> bool {
    path.ends_with(".vue") || path.ends_with(".svelte") || path.ends_with(".astro")
}

pub fn is_ts_or_js_source(path: &str) -> bool {
    if path.ends_with(".d.ts") || path.ends_with(".d.mts") || path.ends_with(".d.cts") {
        return false;
    }
    [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]
        .iter()
        .any(|ext| path.ends_with(ext))
}

pub fn is_admittable_ts_file(path: &str) -> bool {
    is_ts_or_js_source(path) || is_sfc_path(path)
}

/// Extracts script blocks from `.vue`, `.svelte`, or `.astro` files, padding with newlines
/// so byte offsets preserve exact 1-based line numbers from the original file.
/// Fails closed on unclosed `<script>` blocks or unclosed Astro frontmatter.
pub fn extract_sfc_script(path: &str, raw: &str) -> Result<ExtractedScript, ScanError> {
    if path.ends_with(".astro") {
        return extract_astro_frontmatter(path, raw);
    }
    extract_html_script_blocks(path, raw)
}

fn extract_astro_frontmatter(path: &str, raw: &str) -> Result<ExtractedScript, ScanError> {
    let trimmed = raw.trim_start_matches('\u{feff}');
    let first_line = trimmed.lines().next().unwrap_or("");
    if first_line.trim() != "---" {
        return Ok(ExtractedScript {
            code: String::new(),
            source_type: SourceType::ts(),
        });
    }
    let Some(first_nl) = trimmed.find('\n') else {
        return Err(ScanError::Setup(format!(
            "unclosed Astro frontmatter in {path}"
        )));
    };
    let body_start = &trimmed[first_nl + 1..];
    let mut lines = vec![String::new()];
    let mut closed = false;
    for line in body_start.lines() {
        if line.trim() == "---" {
            closed = true;
            break;
        }
        lines.push(line.to_string());
    }
    if !closed {
        return Err(ScanError::Setup(format!(
            "unclosed Astro frontmatter in {path}"
        )));
    }
    Ok(ExtractedScript {
        code: lines.join("\n"),
        source_type: SourceType::ts(),
    })
}

fn extract_html_script_blocks(path: &str, raw: &str) -> Result<ExtractedScript, ScanError> {
    let bytes = raw.as_bytes();
    let mut out = String::new();
    let mut current_line = 0usize;
    let mut is_tsx = false;
    let mut i = 0usize;

    while i < bytes.len() {
        if bytes[i..].starts_with(b"<!--") {
            i = skip_html_comment(bytes, i);
            continue;
        }
        if bytes[i] != b'<' {
            i += 1;
            continue;
        }
        let Some((tag_name, tag_end, is_self_closing)) = parse_markup_tag(raw, i)? else {
            i += 1;
            continue;
        };
        if tag_name.eq_ignore_ascii_case("style") && !is_self_closing {
            let content_start = tag_end + 1;
            i = find_raw_tag_close(&raw[content_start..], "style")
                .map(|(_, rel_end)| content_start + rel_end)
                .unwrap_or(bytes.len());
            continue;
        }
        if !tag_name.eq_ignore_ascii_case("script") || is_self_closing {
            i = tag_end + 1;
            continue;
        }

        let open_tag = &raw[i..=tag_end];
        if has_jsx_lang_attr(open_tag) {
            is_tsx = true;
        }
        let content_start = tag_end + 1;
        let Some((rel_close_start, rel_close_end)) =
            find_raw_tag_close(&raw[content_start..], "script")
        else {
            return Err(ScanError::Setup(format!(
                "unclosed <script> block in {path}"
            )));
        };
        let content_end = content_start + rel_close_start;

        let target_line = raw[..content_start].bytes().filter(|&b| b == b'\n').count();
        while current_line < target_line {
            out.push('\n');
            current_line += 1;
        }
        let slice = &raw[content_start..content_end];
        out.push_str(slice);
        current_line += slice.bytes().filter(|&b| b == b'\n').count();
        i = content_start + rel_close_end;
    }

    let source_type = if is_tsx {
        SourceType::tsx()
    } else {
        SourceType::ts()
    };
    Ok(ExtractedScript {
        code: out,
        source_type,
    })
}

fn skip_html_comment(bytes: &[u8], start: usize) -> usize {
    let rest = &bytes[start + 4..];
    rest.windows(3)
        .position(|w| w == b"-->")
        .map(|rel| start + 4 + rel + 3)
        .unwrap_or(bytes.len())
}

/// Parses an HTML/Vue/Svelte tag starting at `<` while respecting quoted attribute values
/// so `<div title="<script>">` is never mistaken for a `<script>` opening tag.
fn parse_markup_tag(raw: &str, start: usize) -> Result<Option<(&str, usize, bool)>, ScanError> {
    let bytes = raw.as_bytes();
    let Some(&first) = bytes.get(start + 1) else {
        return Ok(None);
    };
    if first == b'/' || first == b'!' || first == b'?' {
        let Some(end) = find_tag_close_gt(bytes, start + 1) else {
            return Ok(None);
        };
        return Ok(Some(("", end, true)));
    }
    if !first.is_ascii_alphabetic() {
        return Ok(None);
    }
    let mut name_end = start + 2;
    while name_end < bytes.len()
        && (bytes[name_end].is_ascii_alphanumeric()
            || matches!(bytes[name_end], b'-' | b':' | b'_'))
    {
        name_end += 1;
    }
    let tag_name = &raw[start + 1..name_end];
    let Some(tag_end) = find_tag_close_gt(bytes, name_end) else {
        if tag_name.eq_ignore_ascii_case("script") {
            return Err(ScanError::Setup(
                "unclosed <script> opening tag".to_string(),
            ));
        }
        return Ok(None);
    };
    let is_self_closing = raw[name_end..tag_end].trim_end().ends_with('/');
    Ok(Some((tag_name, tag_end, is_self_closing)))
}

fn find_tag_close_gt(bytes: &[u8], mut i: usize) -> Option<usize> {
    let mut quote: Option<u8> = None;
    while i < bytes.len() {
        let b = bytes[i];
        if let Some(q) = quote {
            if b == q {
                quote = None;
            }
            i += 1;
            continue;
        }
        if b == b'"' || b == b'\'' {
            quote = Some(b);
            i += 1;
            continue;
        }
        if b == b'>' {
            return Some(i);
        }
        i += 1;
    }
    None
}

fn has_jsx_lang_attr(open_tag: &str) -> bool {
    open_tag.contains("lang=\"tsx\"")
        || open_tag.contains("lang='tsx'")
        || open_tag.contains("lang=\"jsx\"")
        || open_tag.contains("lang='jsx'")
}

/// Matches `</tag>` with optional ASCII whitespace before `>` (e.g. `</script >`).
/// Returns `(start_of_close_tag, end_after_gt)`.
fn find_raw_tag_close(haystack: &str, tag: &str) -> Option<(usize, usize)> {
    let needle = format!("</{tag}");
    let lower = haystack.to_ascii_lowercase();
    let bytes = lower.as_bytes();
    let mut offset = 0usize;
    while let Some(pos) = lower[offset..].find(&needle) {
        let abs = offset + pos;
        let mut idx = abs + needle.len();
        while idx < bytes.len() && bytes[idx].is_ascii_whitespace() {
            idx += 1;
        }
        if idx < bytes.len() && bytes[idx] == b'>' {
            return Some((abs, idx + 1));
        }
        offset = abs + needle.len();
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preserves_line_numbers_in_vue_and_astro() {
        let vue = "<template>\n  <div/>\n</template>\n<script setup lang=\"ts\">\nimport { x } from './a';\n</script>\n";
        let extracted = extract_sfc_script("App.vue", vue).unwrap();
        let line_idx = extracted
            .code
            .lines()
            .position(|l| l.contains("import { x }"))
            .expect("import found");
        assert_eq!(line_idx + 1, 5);

        let astro = "---\nimport { y } from './b';\n---\n<div/>\n";
        let astro_ext = extract_sfc_script("Page.astro", astro).unwrap();
        let astro_line = astro_ext
            .code
            .lines()
            .position(|l| l.contains("import { y }"))
            .expect("import found");
        assert_eq!(astro_line + 1, 2);
    }

    #[test]
    fn handles_markup_context_comments_attrs_and_rejects_unclosed() {
        let spaced = "<script lang=\"ts\">\nexport const a = 1;\n</script >\n";
        let ext = extract_sfc_script("Spaced.vue", spaced).unwrap();
        assert!(ext.code.contains("export const a = 1;"));

        let commented = "<!--\n<script lang=\"ts\">\nimport './missing';\n</script>\n-->\n<script lang=\"ts\">\nexport const b = 2;\n</script>\n";
        let c_ext = extract_sfc_script("Commented.vue", commented).unwrap();
        assert!(!c_ext.code.contains("./missing"));
        let line_idx = c_ext
            .code
            .lines()
            .position(|l| l.contains("export const b = 2;"))
            .expect("real script extracted");
        assert_eq!(line_idx + 1, 7);

        let comment_in_script = "<script>const html = \"<!--\";</script>\n<script setup>import \"./second\";</script>\n";
        let s_ext = extract_sfc_script("TwoScripts.vue", comment_in_script).unwrap();
        assert!(s_ext.code.contains("import \"./second\""));

        let quoted_attr = "<template><div title=\"<script>\">Hi</div></template>\n";
        let q_ext = extract_sfc_script("Attr.vue", quoted_attr).unwrap();
        assert!(q_ext.code.trim().is_empty());

        let unclosed = "<script lang=\"ts\">\nimport './missing';\n";
        assert!(extract_sfc_script("Broken.vue", unclosed).is_err());

        let unclosed_astro = "---\nimport './missing';\n<div/>\n";
        assert!(extract_sfc_script("Broken.astro", unclosed_astro).is_err());
    }
}
