use oxc_span::SourceType;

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
pub fn extract_sfc_script(path: &str, raw: &str) -> ExtractedScript {
    if path.ends_with(".astro") {
        return extract_astro_frontmatter(raw);
    }
    extract_html_script_blocks(raw)
}

fn extract_astro_frontmatter(raw: &str) -> ExtractedScript {
    let trimmed = raw.trim_start_matches('\u{feff}');
    if !trimmed.starts_with("---") {
        return ExtractedScript {
            code: String::new(),
            source_type: SourceType::ts(),
        };
    }
    let after_open = &trimmed[3..];
    let Some(first_nl) = after_open.find('\n') else {
        return ExtractedScript {
            code: String::new(),
            source_type: SourceType::ts(),
        };
    };
    let body_start = &after_open[first_nl + 1..];
    let mut lines = vec![String::new()];
    for line in body_start.lines() {
        if line.trim() == "---" {
            break;
        }
        lines.push(line.to_string());
    }
    ExtractedScript {
        code: lines.join("\n"),
        source_type: SourceType::ts(),
    }
}

fn extract_html_script_blocks(raw: &str) -> ExtractedScript {
    let mut out = String::new();
    let mut current_line = 0usize;
    let mut is_tsx = false;
    let mut cursor = 0usize;

    while let Some(rel_open) = find_script_open(&raw[cursor..]) {
        let open_start = cursor + rel_open;
        let Some(rel_tag_end) = raw[open_start..].find('>') else {
            break;
        };
        let tag_end = open_start + rel_tag_end;
        let open_tag = &raw[open_start..=tag_end];
        if open_tag.contains("lang=\"tsx\"")
            || open_tag.contains("lang='tsx'")
            || open_tag.contains("lang=\"jsx\"")
            || open_tag.contains("lang='jsx'")
        {
            is_tsx = true;
        }

        let content_start = tag_end + 1;
        let Some(rel_close) = find_script_close(&raw[content_start..]) else {
            break;
        };
        let content_end = content_start + rel_close;

        let target_line = raw[..content_start].bytes().filter(|&b| b == b'\n').count();
        while current_line < target_line {
            out.push('\n');
            current_line += 1;
        }
        let slice = &raw[content_start..content_end];
        out.push_str(slice);
        current_line += slice.bytes().filter(|&b| b == b'\n').count();
        cursor = content_end + "</script>".len();
    }

    let source_type = if is_tsx {
        SourceType::tsx()
    } else {
        SourceType::ts()
    };
    ExtractedScript {
        code: out,
        source_type,
    }
}

fn find_script_open(haystack: &str) -> Option<usize> {
    let lower = haystack.to_ascii_lowercase();
    let mut offset = 0usize;
    while let Some(pos) = lower[offset..].find("<script") {
        let abs = offset + pos;
        let next = lower.as_bytes().get(abs + 7).copied();
        if matches!(next, Some(b'>' | b' ' | b'\t' | b'\r' | b'\n')) {
            return Some(abs);
        }
        offset = abs + 7;
    }
    None
}

fn find_script_close(haystack: &str) -> Option<usize> {
    haystack.to_ascii_lowercase().find("</script>")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preserves_line_numbers_in_vue_and_astro() {
        let vue = "<template>\n  <div/>\n</template>\n<script setup lang=\"ts\">\nimport { x } from './a';\n</script>\n";
        let extracted = extract_sfc_script("App.vue", vue);
        let line_idx = extracted
            .code
            .lines()
            .position(|l| l.contains("import { x }"))
            .expect("import found");
        assert_eq!(line_idx + 1, 5);

        let astro = "---\nimport { y } from './b';\n---\n<div/>\n";
        let astro_ext = extract_sfc_script("Page.astro", astro);
        let astro_line = astro_ext
            .code
            .lines()
            .position(|l| l.contains("import { y }"))
            .expect("import found");
        assert_eq!(astro_line + 1, 2);
    }
}
