use crate::config::Config;
use crate::model::{Finding, Model, dir_of, scoped_key};
use crate::rules::Language;
use rustc_hash::{FxHashMap, FxHashSet};
use std::collections::BTreeMap;

fn is_flat_by_convention(dir: &str) -> bool {
    let parts: Vec<&str> = dir.split('/').collect();
    if parts.iter().any(|&p| p == "migration" || p == "migrations") {
        return true;
    }
    if parts.ends_with(&["components", "ui"]) {
        return true;
    }
    parts.len() >= 2 && parts[0] == "registry" && parts.last() == Some(&"ui")
}

fn record_directory_ancestors<'a>(
    lang: Language,
    file_path: &'a str,
    file_dir: &'a str,
    members: &mut BTreeMap<&'a str, FxHashSet<&'a str>>,
) {
    // For Go, files inside one package are governed by `go/wide-package` (added in S4);
    // `wide-directory` counts child sub-packages (subdirectories) only.
    let mut child = file_path;
    let mut is_file_entry = true;
    let mut dir = file_dir;
    loop {
        let skip_go_file = lang == Language::Go && is_file_entry;
        if !skip_go_file && !members.entry(dir).or_default().insert(child) {
            break;
        }
        if dir == "." {
            break;
        }
        child = dir;
        dir = dir_of(dir);
        is_file_entry = false;
    }
}

pub fn run_wide_directories(model: &Model, config: &Config) -> Vec<Finding> {
    let max = usize::try_from(config.rule_limit("wide-directory", "max")).expect("fits in usize");
    let mut by_lang: BTreeMap<Language, BTreeMap<&str, FxHashSet<&str>>> = BTreeMap::new();
    let mut first_file: FxHashMap<(Language, &str), &str> = FxHashMap::default();

    for file in &model.files {
        let lang = file.language;
        let members = by_lang.entry(lang).or_default();
        let file_path = file.rel_path.as_str();
        let file_dir = dir_of(file_path);
        first_file
            .entry((lang, file_dir))
            .and_modify(|existing| {
                if file_path < *existing {
                    *existing = file_path;
                }
            })
            .or_insert(file_path);
        record_directory_ancestors(lang, file_path, file_dir, members);
    }

    let mut out = Vec::new();
    for (language, dirs) in by_lang {
        emit_wide_dirs_for_language(language, dirs, &first_file, max, &mut out);
    }
    out
}

fn emit_wide_dirs_for_language(
    language: Language,
    dirs: BTreeMap<&str, FxHashSet<&str>>,
    first_file: &FxHashMap<(Language, &str), &str>,
    max: usize,
    out: &mut Vec<Finding>,
) {
    let label = if language == Language::Go {
        "sub-packages"
    } else {
        "files and directories"
    };
    for (dir, entries) in dirs {
        if entries.len() <= max || is_flat_by_convention(dir) {
            continue;
        }
        let at = first_file
            .get(&(language, dir))
            .copied()
            .unwrap_or(dir)
            .to_string();
        out.push(Finding {
            rule: "wide-directory".to_string(),
            language,
            key: scoped_key(language, "", dir.to_string()),
            measure: u32::try_from(entries.len()).expect("entry count fits in u32"),
            unit: "entries".to_string(),
            title: format!(
                "`{dir}/` is wide: it holds {} {label}, more than {max}",
                entries.len()
            ),
            at,
            notes: Vec::new(),
            body: Vec::new(),
        });
    }
}

pub fn run_long_files(model: &Model, config: &Config) -> Vec<Finding> {
    let max = config.rule_limit("long-file", "max");
    let mut out = Vec::new();
    for file in &model.files {
        if file.code_lines <= max {
            continue;
        }
        out.push(Finding {
            rule: "long-file".to_string(),
            language: file.language,
            key: file.rel_path.clone(),
            measure: file.code_lines,
            unit: "lines".to_string(),
            title: format!(
                "`{}` is long: it has {} lines, more than {max}",
                file.rel_path, file.code_lines
            ),
            at: format!("{}:1", file.rel_path),
            notes: Vec::new(),
            body: Vec::new(),
        });
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::PackageId;
    use std::path::PathBuf;

    #[test]
    fn wide_directory_exempts_ui_and_ignores_go_package_files() {
        let mut model = Model::new(PathBuf::from("/repo"));
        let config =
            Config::parse_toml("[rules.wide-directory]\nmax = 2\n", "structure-lint.toml").unwrap();

        for i in 0..3 {
            model.add_file(
                format!("src/components/ui/c{i}.tsx"),
                Language::Ts,
                PackageId(0),
                10,
            );
            model.add_file(format!("src/misc/f{i}.ts"), Language::Ts, PackageId(0), 10);
            model.add_file(
                format!("internal/store/s{i}.go"),
                Language::Go,
                PackageId(1),
                10,
            );
        }

        let wide_dirs = run_wide_directories(&model, &config);
        assert_eq!(wide_dirs.len(), 1);
        assert_eq!(wide_dirs[0].key, "src/misc");
        assert_eq!(wide_dirs[0].language, Language::Ts);
        assert_eq!(wide_dirs[0].measure, 3);
    }

    #[test]
    fn wide_directory_keys_are_disambiguated_across_languages() {
        let mut model = Model::new(PathBuf::from("/repo"));
        let config =
            Config::parse_toml("[rules.wide-directory]\nmax = 2\n", "structure-lint.toml").unwrap();
        for i in 0..3 {
            model.add_file(format!("scripts/t{i}.ts"), Language::Ts, PackageId(0), 10);
            model.add_file(format!("scripts/z{i}.zig"), Language::Zig, PackageId(1), 10);
        }
        let mut keys: Vec<String> = run_wide_directories(&model, &config)
            .into_iter()
            .map(|f| f.key)
            .collect();
        keys.sort();
        assert_eq!(keys, vec!["[zig] scripts", "scripts"]);
    }

    #[test]
    fn literal_bracket_ts_directory_never_collides_with_zig_wide_directory() {
        let mut model = Model::new(PathBuf::from("/repo"));
        let config =
            Config::parse_toml("[rules.wide-directory]\nmax = 2\n", "structure-lint.toml").unwrap();
        for i in 0..3 {
            model.add_file(
                format!("[zig] scripts/t{i}.ts"),
                Language::Ts,
                PackageId(0),
                10,
            );
            model.add_file(format!("scripts/z{i}.zig"), Language::Zig, PackageId(1), 10);
        }
        let outcome = crate::engine::evaluate(&model, &config, &[]);
        let mut keys: Vec<String> = outcome
            .report
            .findings
            .into_iter()
            .filter(|f| f.rule == "wide-directory")
            .map(|f| f.key)
            .collect();
        keys.sort();
        assert_eq!(keys, vec!["[ts] [zig] scripts", "[zig] scripts"]);
    }

    #[test]
    fn long_file_flags_files_above_threshold() {
        let mut model = Model::new(PathBuf::from("/repo"));
        model.add_file("src/ok.ts", Language::Ts, PackageId(0), 1500);
        model.add_file("src/huge.ts", Language::Ts, PackageId(0), 1501);

        let findings = run_long_files(&model, &Config::default());
        assert_eq!(findings.len(), 1);
        assert_eq!(findings[0].key, "src/huge.ts");
        assert_eq!(findings[0].measure, 1501);
        assert_eq!(findings[0].unit, "lines");
    }

    #[test]
    fn wide_directory_early_break_preserves_ancestors_and_first_file_for_ts_and_go() {
        let run = |reverse: bool| {
            let mut model = Model::new(PathBuf::from("/repo"));
            let config =
                Config::parse_toml("[rules.wide-directory]\nmax = 2\n", "structure-lint.toml")
                    .unwrap();
            let mut entries = vec![
                ("pkg/a/b/c1/z.ts", Language::Ts),
                ("pkg/a/b/c1/a.ts", Language::Ts),
                ("pkg/a/b/c2/f.ts", Language::Ts),
                ("pkg/a/b/c3/f.ts", Language::Ts),
                ("go/root/s1/a.go", Language::Go),
                ("go/root/s1/b.go", Language::Go),
                ("go/root/s2/a.go", Language::Go),
                ("go/root/s3/a.go", Language::Go),
            ];
            if reverse {
                entries.reverse();
            }
            for (path, lang) in entries {
                model.add_file(path, lang, PackageId(0), 10);
            }
            run_wide_directories(&model, &config)
        };

        let fwd = run(false);
        let rev = run(true);
        assert_eq!(fwd, rev);
        assert_eq!(fwd.len(), 2);
        assert_eq!(fwd[0].key, "pkg/a/b");
        assert_eq!(fwd[0].measure, 3);
        assert_eq!(fwd[0].at, "pkg/a/b");
        assert_eq!(fwd[1].key, "[go] go/root");
        assert_eq!(fwd[1].measure, 3);
    }
}
