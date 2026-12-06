use crate::cargo::CrateSpec;
use crate::cfg::TargetProfile;
use crate::extract::{ExtractedFile, ExtractedModule, extract_rust_file};
use rayon::prelude::*;
use rustc_hash::FxHashSet;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use structure_lint_core::engine::{CollectMode, ScanError};
use structure_lint_core::model::UnresolvedImport;

pub struct LoadedModule {
    pub mod_idx: usize,
    pub parent: Option<usize>,
    pub logical_path: String,
    pub file_path: PathBuf,
    pub file_rel: String,
    pub is_generated: bool,
    pub code_lines: u32,
    pub data: ExtractedModule,
    pub children: BTreeMap<String, usize>,
    pub external_children: FxHashSet<String>,
    pub mod_decl_edges: Vec<(usize, u32)>,
}

pub struct LoadedTarget {
    pub package_index: u32,
    pub crate_name: String,
    pub target_id: String,
    pub external_crates: FxHashSet<String>,
    pub modules: Vec<LoadedModule>,
}

pub struct LoadedWorkspace {
    pub targets: Vec<LoadedTarget>,
    pub unresolved: Vec<UnresolvedImport>,
    pub external_unresolved: u32,
    pub opaque_includes: u32,
}

#[derive(Clone)]
struct DirContext {
    default_dir: PathBuf,
    path_attr_dir: PathBuf,
}

struct PendingTarget {
    crate_idx: usize,
    target_idx: usize,
    modules: Vec<LoadedModule>,
    frontier: Vec<(usize, DirContext)>,
}

struct FrontierState<'a> {
    discoveries: &'a mut Vec<ChildModDiscovery>,
    unresolved: &'a mut Vec<UnresolvedImport>,
    external_unresolved: &'a mut u32,
    counted_include_keys: &'a mut FxHashSet<(PathBuf, String)>,
    opaque_includes: &'a mut u32,
}

struct ChildSpec {
    parent_mod_idx: usize,
    child_name: String,
    file_path: PathBuf,
    file_rel: String,
    is_generated: bool,
    code_lines: u32,
    data: ExtractedModule,
    is_external: bool,
    decl_line: u32,
}

struct ChildModDiscovery {
    pt_idx: usize,
    crate_idx: usize,
    parent_mod_idx: usize,
    child_name: String,
    decl_line: u32,
    file_path: PathBuf,
    child_dir_ctx: DirContext,
}

pub fn load_workspace(
    root: &Path,
    crates: &[CrateSpec],
    base_profile: &TargetProfile,
    mode: CollectMode,
) -> Result<LoadedWorkspace, ScanError> {
    let crate_profiles: Vec<TargetProfile> = crates
        .iter()
        .map(|k| base_profile.with_features(&k.default_features))
        .collect();

    let mut file_cache: BTreeMap<(usize, PathBuf), Arc<ExtractedFile>> = BTreeMap::new();
    let mut initial_wave: Vec<(usize, PathBuf)> = Vec::new();

    for (crate_idx, krate) in crates.iter().enumerate() {
        for target in &krate.targets {
            initial_wave.push((crate_idx, target.root_file.clone()));
        }
    }
    extract_wave(root, initial_wave, &crate_profiles, mode, &mut file_cache)?;

    let mut pending_targets = Vec::new();
    for (crate_idx, krate) in crates.iter().enumerate() {
        for (target_idx, target) in krate.targets.iter().enumerate() {
            let extracted = &file_cache[&(crate_idx, target.root_file.clone())];
            let dir = target
                .root_file
                .parent()
                .expect("crate root file has parent dir")
                .to_path_buf();
            let root_mod = LoadedModule {
                mod_idx: 0,
                parent: None,
                logical_path: "crate".to_string(),
                file_path: target.root_file.clone(),
                file_rel: extracted.rel_path.clone(),
                is_generated: extracted.is_generated,
                code_lines: extracted.code_lines,
                data: extracted.root_module.clone(),
                children: BTreeMap::new(),
                external_children: FxHashSet::default(),
                mod_decl_edges: Vec::new(),
            };
            pending_targets.push(PendingTarget {
                crate_idx,
                target_idx,
                modules: vec![root_mod],
                frontier: vec![(
                    0,
                    DirContext {
                        default_dir: dir.clone(),
                        path_attr_dir: dir,
                    },
                )],
            });
        }
    }

    let mut unresolved: Vec<UnresolvedImport> = Vec::new();
    let mut external_unresolved = 0u32;
    let mut counted_include_keys: FxHashSet<(PathBuf, String)> = FxHashSet::default();
    let mut opaque_includes = 0u32;

    loop {
        let mut discoveries: Vec<ChildModDiscovery> = Vec::new();
        let mut state = FrontierState {
            discoveries: &mut discoveries,
            unresolved: &mut unresolved,
            external_unresolved: &mut external_unresolved,
            counted_include_keys: &mut counted_include_keys,
            opaque_includes: &mut opaque_includes,
        };
        for (pt_idx, pt) in pending_targets.iter_mut().enumerate() {
            let frontier = std::mem::take(&mut pt.frontier);
            expand_target_frontier(pt_idx, pt, frontier, &mut state);
        }
        if discoveries.is_empty() {
            break;
        }
        let next_wave: Vec<(usize, PathBuf)> = discoveries
            .iter()
            .filter(|d| !file_cache.contains_key(&(d.crate_idx, d.file_path.clone())))
            .map(|d| (d.crate_idx, d.file_path.clone()))
            .collect();
        extract_wave(root, next_wave, &crate_profiles, mode, &mut file_cache)?;

        for disc in discoveries {
            let extracted = &file_cache[&(disc.crate_idx, disc.file_path.clone())];
            attach_external_child(
                &mut pending_targets[disc.pt_idx],
                disc,
                extracted,
                &mut unresolved,
            );
        }
    }

    let targets = pending_targets
        .into_iter()
        .map(|pt| {
            let krate = &crates[pt.crate_idx];
            let target = &krate.targets[pt.target_idx];
            LoadedTarget {
                package_index: krate.package_index,
                crate_name: krate.crate_name.clone(),
                target_id: target.target_id.clone(),
                external_crates: krate.external_crates.clone(),
                modules: pt.modules,
            }
        })
        .collect();

    Ok(LoadedWorkspace {
        targets,
        unresolved,
        external_unresolved,
        opaque_includes,
    })
}

type FileCacheKey = (usize, PathBuf);
type WaveResult = Result<Vec<(FileCacheKey, ExtractedFile)>, ScanError>;

fn extract_wave(
    root: &Path,
    mut keys: Vec<FileCacheKey>,
    crate_profiles: &[TargetProfile],
    mode: CollectMode,
    cache: &mut BTreeMap<FileCacheKey, Arc<ExtractedFile>>,
) -> Result<(), ScanError> {
    keys.sort();
    keys.dedup();
    keys.retain(|k| !cache.contains_key(k));
    if keys.is_empty() {
        return Ok(());
    }

    let results: WaveResult = keys
        .par_iter()
        .map(|(crate_idx, path)| {
            let extracted = extract_rust_file(root, path, &crate_profiles[*crate_idx], mode)?;
            Ok(((*crate_idx, path.clone()), extracted))
        })
        .collect();

    for (key, extracted) in results? {
        cache.insert(key, Arc::new(extracted));
    }
    Ok(())
}

fn expand_target_frontier(
    pt_idx: usize,
    pt: &mut PendingTarget,
    frontier: Vec<(usize, DirContext)>,
    state: &mut FrontierState<'_>,
) {
    let mut stack = frontier;
    while let Some((mod_idx, dir_ctx)) = stack.pop() {
        record_opaque_includes(
            &pt.modules[mod_idx],
            state.counted_include_keys,
            state.opaque_includes,
        );

        let inline_mods = std::mem::take(&mut pt.modules[mod_idx].data.inline_mods);
        let external_mods = std::mem::take(&mut pt.modules[mod_idx].data.external_mods);
        attach_inline_mods(
            pt,
            mod_idx,
            &dir_ctx,
            inline_mods,
            &mut stack,
            state.unresolved,
        );
        queue_external_mods(pt_idx, pt, mod_idx, &dir_ctx, external_mods, state);
    }
}

fn attach_inline_mods(
    pt: &mut PendingTarget,
    mod_idx: usize,
    dir_ctx: &DirContext,
    inline_mods: Vec<crate::extract::InlineModData>,
    stack: &mut Vec<(usize, DirContext)>,
    unresolved: &mut Vec<UnresolvedImport>,
) {
    let parent_file = pt.modules[mod_idx].file_path.clone();
    let parent_rel = pt.modules[mod_idx].file_rel.clone();
    let parent_gen = pt.modules[mod_idx].is_generated;
    let parent_lines = pt.modules[mod_idx].code_lines;

    for inline in inline_mods {
        let child_dir = match inline.path_attr {
            Some(explicit) => dir_ctx.path_attr_dir.join(explicit),
            None => dir_ctx.default_dir.join(&inline.name),
        };
        let spec = ChildSpec {
            parent_mod_idx: mod_idx,
            child_name: inline.name,
            file_path: parent_file.clone(),
            file_rel: parent_rel.clone(),
            is_generated: parent_gen,
            code_lines: parent_lines,
            data: inline.module,
            is_external: false,
            decl_line: inline.line,
        };
        let Some(child_idx) = register_child(pt, spec, unresolved) else {
            continue;
        };
        stack.push((
            child_idx,
            DirContext {
                default_dir: child_dir.clone(),
                path_attr_dir: child_dir,
            },
        ));
    }
}

fn queue_external_mods(
    pt_idx: usize,
    pt: &mut PendingTarget,
    mod_idx: usize,
    dir_ctx: &DirContext,
    external_mods: Vec<crate::extract::ExternalModDecl>,
    state: &mut FrontierState<'_>,
) {
    let parent_rel = pt.modules[mod_idx].file_rel.clone();
    for ext in external_mods {
        match resolve_external_mod_file(dir_ctx, &ext.name, ext.path_attr.as_deref()) {
            ExternalModResolution::Found(canon_path, child_dir_ctx) => {
                state.discoveries.push(ChildModDiscovery {
                    pt_idx,
                    crate_idx: pt.crate_idx,
                    parent_mod_idx: mod_idx,
                    child_name: ext.name,
                    decl_line: ext.line,
                    file_path: canon_path,
                    child_dir_ctx,
                });
            }
            ExternalModResolution::VendoredExcluded => {
                pt.modules[mod_idx].external_children.insert(ext.name);
                *state.external_unresolved = state.external_unresolved.saturating_add(1);
            }
            ExternalModResolution::Missing(reason) => {
                let specifier = match ext.path_attr {
                    Some(p) => format!("#[path = \"{p}\"] mod {};", ext.name),
                    None => format!("mod {};", ext.name),
                };
                state.unresolved.push(UnresolvedImport {
                    file: parent_rel.clone(),
                    line: ext.line,
                    specifier,
                    reason,
                });
            }
        }
    }
}

fn record_opaque_includes(
    module: &LoadedModule,
    counted: &mut FxHashSet<(PathBuf, String)>,
    total: &mut u32,
) {
    if module.data.opaque_includes == 0 {
        return;
    }
    if counted.insert((module.file_path.clone(), module.logical_path.clone())) {
        *total = total.saturating_add(module.data.opaque_includes);
    }
}

fn attach_external_child(
    pt: &mut PendingTarget,
    disc: ChildModDiscovery,
    extracted: &ExtractedFile,
    unresolved: &mut Vec<UnresolvedImport>,
) {
    let spec = ChildSpec {
        parent_mod_idx: disc.parent_mod_idx,
        child_name: disc.child_name,
        file_path: disc.file_path,
        file_rel: extracted.rel_path.clone(),
        is_generated: extracted.is_generated,
        code_lines: extracted.code_lines,
        data: extracted.root_module.clone(),
        is_external: true,
        decl_line: disc.decl_line,
    };
    let Some(child_idx) = register_child(pt, spec, unresolved) else {
        return;
    };
    pt.frontier.push((child_idx, disc.child_dir_ctx));
}

fn register_child(
    pt: &mut PendingTarget,
    spec: ChildSpec,
    unresolved: &mut Vec<UnresolvedImport>,
) -> Option<usize> {
    if pt.modules[spec.parent_mod_idx]
        .children
        .contains_key(&spec.child_name)
    {
        let parent_rel = pt.modules[spec.parent_mod_idx].file_rel.clone();
        unresolved.push(UnresolvedImport {
            file: parent_rel,
            line: spec.decl_line,
            specifier: format!("mod {};", spec.child_name),
            reason: format!(
                "duplicate active module \"{}\" in {} under active Rust cfg profile",
                spec.child_name, pt.modules[spec.parent_mod_idx].logical_path
            ),
        });
        return None;
    }

    let logical_path = format!(
        "{}::{}",
        pt.modules[spec.parent_mod_idx].logical_path, spec.child_name
    );
    let child_idx = pt.modules.len();
    pt.modules.push(LoadedModule {
        mod_idx: child_idx,
        parent: Some(spec.parent_mod_idx),
        logical_path,
        file_path: spec.file_path,
        file_rel: spec.file_rel,
        is_generated: spec.is_generated,
        code_lines: spec.code_lines,
        data: spec.data,
        children: BTreeMap::new(),
        external_children: FxHashSet::default(),
        mod_decl_edges: Vec::new(),
    });
    pt.modules[spec.parent_mod_idx]
        .children
        .insert(spec.child_name, child_idx);
    if spec.is_external {
        pt.modules[spec.parent_mod_idx]
            .mod_decl_edges
            .push((child_idx, spec.decl_line));
    }
    Some(child_idx)
}

enum ExternalModResolution {
    Found(PathBuf, DirContext),
    VendoredExcluded,
    Missing(String),
}

fn is_vendored_path_attr(explicit: &str) -> bool {
    explicit
        .split(['/', '\\'])
        .any(|seg| matches!(seg, "vendor" | "third_party" | "third-party" | "vendored"))
}

fn resolve_external_mod_file(
    dir_ctx: &DirContext,
    child_name: &str,
    path_attr: Option<&str>,
) -> ExternalModResolution {
    if let Some(explicit) = path_attr {
        return resolve_explicit_path_attr(dir_ctx, explicit);
    }

    let named = dir_ctx.default_dir.join(format!("{child_name}.rs"));
    let nested = dir_ctx.default_dir.join(child_name).join("mod.rs");
    let has_named = named.is_file();
    let has_nested = nested.is_file();
    if has_named && has_nested {
        return ExternalModResolution::Missing(format!(
            "ambiguous module \"{child_name}\": both {} and {} exist",
            named.display(),
            nested.display()
        ));
    }
    if has_named {
        return resolve_named_mod_file(&named, child_name);
    }
    if has_nested {
        return resolve_nested_mod_rs(&nested);
    }
    ExternalModResolution::Missing(format!(
        "module file not found (tried {} and {})",
        named.display(),
        nested.display()
    ))
}

fn resolve_explicit_path_attr(dir_ctx: &DirContext, explicit: &str) -> ExternalModResolution {
    let candidate = dir_ctx.path_attr_dir.join(explicit);
    if !candidate.is_file() {
        if is_vendored_path_attr(explicit) {
            return ExternalModResolution::VendoredExcluded;
        }
        return ExternalModResolution::Missing(format!(
            "#[path = \"{explicit}\"] target not found at {}",
            candidate.display()
        ));
    }
    let Ok(canon) = candidate.canonicalize() else {
        return ExternalModResolution::Missing(format!(
            "cannot canonicalize {}",
            candidate.display()
        ));
    };
    let parent = canon
        .parent()
        .expect("module file has parent dir")
        .to_path_buf();
    ExternalModResolution::Found(
        canon,
        DirContext {
            default_dir: parent.clone(),
            path_attr_dir: parent,
        },
    )
}

fn resolve_named_mod_file(named: &Path, child_name: &str) -> ExternalModResolution {
    let Ok(canon) = named.canonicalize() else {
        return ExternalModResolution::Missing(format!("cannot canonicalize {}", named.display()));
    };
    let file_dir = canon
        .parent()
        .expect("module file has parent dir")
        .to_path_buf();
    ExternalModResolution::Found(
        canon,
        DirContext {
            default_dir: file_dir.join(child_name),
            path_attr_dir: file_dir,
        },
    )
}

fn resolve_nested_mod_rs(nested: &Path) -> ExternalModResolution {
    let Ok(canon) = nested.canonicalize() else {
        return ExternalModResolution::Missing(format!("cannot canonicalize {}", nested.display()));
    };
    let file_dir = canon
        .parent()
        .expect("module file has parent dir")
        .to_path_buf();
    ExternalModResolution::Found(
        canon,
        DirContext {
            default_dir: file_dir.clone(),
            path_attr_dir: file_dir,
        },
    )
}
