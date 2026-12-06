use crate::config::Config;
use crate::model::{Finding, Model, dir_of};
use crate::rules::Language;
use std::collections::{BTreeMap, BTreeSet};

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

pub fn run_wide_directories(model: &Model, config: &Config) -> Vec<Finding> {
    let max = usize::try_from(config.rule_limit("wide-directory", "max")).expect("fits in usize");
    let mut by_lang: BTreeMap<Language, BTreeMap<String, BTreeSet<String>>> = BTreeMap::new();
    let mut first_file: BTreeMap<(Language, String), String> = BTreeMap::new();

    for file in &model.files {
        let lang = file.language;
        let members = by_lang.entry(lang).or_default();
        let file_dir = dir_of(&file.rel_path).to_string();
        first_file
            .entry((lang, file_dir.clone()))
            .and_modify(|existing| {
                if file.rel_path < *existing {
                    *existing = file.rel_path.clone();
                }
            })
            .or_insert_with(|| file.rel_path.clone());

        // For Go, files inside one package are governed by `go/wide-package`;
        // `wide-directory` counts child sub-packages (subdirectories) only.
        let mut child = file.rel_path.as_str();
        let mut is_file_entry = true;
        let mut dir = dir_of(child);
        loop {
            if !(lang == Language::Go && is_file_entry) {
                members
                    .entry(dir.to_string())
                    .or_default()
                    .insert(child.to_string());
            }
            if dir == "." {
                break;
            }
            child = dir;
            dir = dir_of(dir);
            is_file_entry = false;
        }
    }

    let mut out = Vec::new();
    for (language, dirs) in by_lang {
        for (dir, entries) in dirs {
            if entries.len() <= max || is_flat_by_convention(&dir) {
                continue;
            }
            let at = first_file
                .get(&(language, dir.clone()))
                .cloned()
                .unwrap_or_else(|| dir.clone());
            let label = if language == Language::Go {
                "sub-packages"
            } else {
                "files and directories"
            };
            out.push(Finding {
                rule: "wide-directory".to_string(),
                language,
                key: dir.clone(),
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
    out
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

pub fn run_go_wide_packages(model: &Model, config: &Config) -> Vec<Finding> {
    let max = usize::try_from(config.rule_limit("go/wide-package", "max")).expect("fits in usize");
    let mut packages: BTreeMap<String, Vec<String>> = BTreeMap::new();
    for file in &model.files {
        if file.language != Language::Go {
            continue;
        }
        let dir = dir_of(&file.rel_path).to_string();
        packages.entry(dir).or_default().push(file.rel_path.clone());
    }
    let mut out = Vec::new();
    for (dir, mut files) in packages {
        if files.len() <= max {
            continue;
        }
        files.sort();
        out.push(Finding {
            rule: "go/wide-package".to_string(),
            language: Language::Go,
            key: dir.clone(),
            measure: u32::try_from(files.len()).expect("file count fits in u32"),
            unit: "files".to_string(),
            title: format!(
                "`{dir}/` is a wide Go package: it holds {} files, more than {max}",
                files.len()
            ),
            at: files[0].clone(),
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
    fn wide_directory_exempts_ui_and_separates_go_packages() {
        let mut model = Model::new(PathBuf::from("/repo"));
        let config = Config::parse_json(
            r#"{"rules": {"wide-directory": {"max": 2}, "go/wide-package": {"max": 2}}}"#,
            ".unknot.json",
        )
        .unwrap();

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

        let wide_pkgs = run_go_wide_packages(&model, &config);
        assert_eq!(wide_pkgs.len(), 1);
        assert_eq!(wide_pkgs[0].key, "internal/store");
        assert_eq!(wide_pkgs[0].measure, 3);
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
}
