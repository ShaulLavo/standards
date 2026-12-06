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

/// Replaces HTML comments (`<!-- ... -->`) outside `<script>` blocks with spaces while preserving
/// every `\n` so 1-based line numbers stay exact.
fn mask_html_comments(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i..].starts_with(b"<!--") {
            let end = find_bytes(&bytes[i + 4..], b"-->")
                .map(|rel| i + 4 + rel + 3)
                .unwrap_or(bytes.len());
            for &b in &bytes[i..end] {
                out.push(if b == b'\n' { b'\n' } else { b' ' });
            }
            i = end;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8(out).expect("masking ASCII comment bytes preserves UTF-8")
}

fn find_bytes(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack.windows(needle.len()).position(|w| w == needle)
}

fn extract_html_script_blocks(path: &str, raw: &str) -> Result<ExtractedScript, ScanError> {
    let masked = mask_html_comments(raw);
    let mut out = String::new();
    let mut current_line = 0usize;
    let mut is_tsx = false;
    let mut cursor = 0usize;

    while let Some(rel_open) = find_script_open(&masked[cursor..]) {
        let open_start = cursor + rel_open;
        let Some(rel_tag_end) = masked[open_start..].find('>') else {
            return Err(ScanError::Setup(format!(
                "unclosed <script> opening tag in {path}"
            )));
        };
        let tag_end = open_start + rel_tag_end;
        let open_tag = &masked[open_start..=tag_end];
        if open_tag.trim_end().ends_with("/>") {
            cursor = tag_end + 1;
            continue;
        }
        if open_tag.contains("lang=\"tsx\"")
            || open_tag.contains("lang='tsx'")
            || open_tag.contains("lang=\"jsx\"")
            || open_tag.contains("lang='jsx'")
        {
            is_tsx = true;
        }

        let content_start = tag_end + 1;
        let Some((rel_close_start, rel_close_end)) = find_script_close(&raw[content_start..])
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
        cursor = content_start + rel_close_end;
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

fn find_script_open(haystack: &str) -> Option<usize> {
    let lower = haystack.to_ascii_lowercase();
    let mut offset = 0usize;
    while let Some(pos) = lower[offset..].find("<script") {
        let abs = offset + pos;
        let next = lower.as_bytes().get(abs + 7).copied();
        if matches!(next, Some(b'>' | b'/' | b' ' | b'\t' | b'\r' | b'\n')) {
            return Some(abs);
        }
        offset = abs + 7;
    }
    None
}

/// Matches `</script>` with optional ASCII whitespace before `>` (e.g. `</script >`).
/// Returns `(start_of_close_tag, end_after_gt)`.
fn find_script_close(haystack: &str) -> Option<(usize, usize)> {
    let lower = haystack.to_ascii_lowercase();
    let bytes = lower.as_bytes();
    let mut offset = 0usize;
    while let Some(pos) = lower[offset..].find("</script") {
        let abs = offset + pos;
        let mut idx = abs + "</script".len();
        while idx < bytes.len() && bytes[idx].is_ascii_whitespace() {
            idx += 1;
        }
        if idx < bytes.len() && bytes[idx] == b'>' {
            return Some((abs, idx + 1));
        }
        offset = abs + "</script".len();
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
    fn handles_whitespace_closing_tag_html_comments_and_rejects_unclosed() {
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

        let unclosed = "<script lang=\"ts\">\nimport './missing';\n";
        assert!(extract_sfc_script("Broken.vue", unclosed).is_err());

        let unclosed_astro = "---\nimport './missing';\n<div/>\n";
        assert!(extract_sfc_script("Broken.astro", unclosed_astro).is_err());
    }
}
