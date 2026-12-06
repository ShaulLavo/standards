use crate::model::{EdgeKind, FileId, Finding, Model, plural};
use crate::rules::{Language, find_rule};
use petgraph::algo::tarjan_scc;
use petgraph::graph::DiGraph;
use rustc_hash::{FxHashMap, FxHashSet};
use std::collections::{BTreeMap, BTreeSet, VecDeque};

const SEPARATOR: &str = " <-> ";

type ModuleFilePairs = BTreeMap<(String, String), BTreeMap<(FileId, FileId), u32>>;

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
struct CrossEdge {
    from_file: String,
    to_file: String,
    line: u32,
}

fn is_nested_module(language: Language, a: &str, b: &str) -> bool {
    if a == b {
        return true;
    }
    match language {
        Language::Rust => a.starts_with(&format!("{b}::")) || b.starts_with(&format!("{a}::")),
        Language::Ts | Language::Go | Language::Zig => {
            a == "."
                || b == "."
                || a.starts_with(&format!("{b}/"))
                || b.starts_with(&format!("{a}/"))
        }
    }
}

fn is_dependency_edge(kind: EdgeKind) -> bool {
    !matches!(kind, EdgeKind::TypeOnly | EdgeKind::ModDecl)
}

pub fn run_module_cycles(model: &Model) -> Vec<Finding> {
    let spec = find_rule("module-cycle").expect("module-cycle spec exists");
    let mut findings = Vec::new();
    for language in Language::ALL {
        if !spec.supports(language) {
            continue;
        }
        findings.extend(module_cycles_for_language(model, language));
    }
    findings
}

fn module_cycles_for_language(model: &Model, language: Language) -> Vec<Finding> {
    let mut adj: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
    let mut file_pairs: ModuleFilePairs = BTreeMap::new();
    let mut all_nodes: BTreeSet<String> = BTreeSet::new();

    for edge in &model.edges {
        if !is_dependency_edge(edge.kind) {
            continue;
        }
        let from_node = model.node(edge.from_node);
        let to_node = model.node(edge.to_node);
        if from_node.language != language || to_node.language != language {
            continue;
        }
        if is_nested_module(language, &from_node.key, &to_node.key) {
            continue;
        }
        all_nodes.insert(from_node.key.clone());
        all_nodes.insert(to_node.key.clone());
        adj.entry(from_node.key.clone())
            .or_default()
            .insert(to_node.key.clone());
        let pair_map = file_pairs
            .entry((from_node.key.clone(), to_node.key.clone()))
            .or_default();
        let entry = pair_map
            .entry((edge.from_file, edge.to_file))
            .or_insert(edge.line);
        if edge.line < *entry {
            *entry = edge.line;
        }
    }

    let sccs = compute_sccs(&all_nodes, &adj);
    let mut out = Vec::with_capacity(sccs.len());
    for comp in sccs {
        out.push(build_module_cycle_finding(
            model,
            language,
            comp,
            &file_pairs,
        ));
    }
    out
}

fn build_module_cycle_finding(
    model: &Model,
    language: Language,
    comp: Vec<String>,
    file_pairs: &ModuleFilePairs,
) -> Finding {
    let inside: FxHashSet<&str> = comp.iter().map(String::as_str).collect();
    let mut links: Vec<(String, String, Vec<CrossEdge>)> = Vec::new();
    let mut distinct_pairs: BTreeSet<(FileId, FileId)> = BTreeSet::new();

    for a in &comp {
        for b in &comp {
            if a == b {
                continue;
            }
            let Some(pairs) = file_pairs.get(&(a.clone(), b.clone())) else {
                continue;
            };
            let mut edges = Vec::with_capacity(pairs.len());
            for (&(from_id, to_id), &line) in pairs {
                distinct_pairs.insert((from_id, to_id));
                edges.push(CrossEdge {
                    from_file: model.file(from_id).rel_path.clone(),
                    to_file: model.file(to_id).rel_path.clone(),
                    line,
                });
            }
            edges.sort();
            links.push((a.clone(), b.clone(), edges));
        }
    }

    let order = greedy_layering(&comp, &links);
    let rank: FxHashMap<&str, usize> = order
        .iter()
        .enumerate()
        .map(|(idx, name)| (name.as_str(), idx))
        .collect();

    let mut back_links: Vec<&(String, String, Vec<CrossEdge>)> = links
        .iter()
        .filter(|(a, b, _)| {
            inside.contains(a.as_str())
                && inside.contains(b.as_str())
                && rank[a.as_str()] < rank[b.as_str()]
        })
        .collect();
    back_links.sort_by(|x, y| {
        x.2.len()
            .cmp(&y.2.len())
            .then_with(|| x.0.cmp(&y.0))
            .then_with(|| x.1.cmp(&y.1))
    });

    let upward_count: usize = back_links.iter().map(|l| l.2.len()).sum();
    let measure = u32::try_from(distinct_pairs.len()).expect("edge count fits in u32");
    let first_edge = back_links
        .first()
        .and_then(|l| l.2.first())
        .or_else(|| links.first().and_then(|l| l.2.first()))
        .expect("SCC contains at least one edge");
    let at = format!("{}:{}", first_edge.from_file, first_edge.line);

    let notes: Vec<String> = back_links
        .iter()
        .flat_map(|l| l.2.iter())
        .take(12)
        .map(|edge| {
            format!(
                "upward import: {}:{} -> {}",
                edge.from_file, edge.line, edge.to_file
            )
        })
        .collect();

    let title = format!(
        "{} import each other across {}; {} against the layers",
        plural(comp.len(), "module", "modules"),
        plural(distinct_pairs.len(), "file edge", "file edges"),
        plural(upward_count, "import goes", "imports go"),
    );

    Finding {
        rule: "module-cycle".to_string(),
        language,
        key: comp.join(SEPARATOR),
        measure,
        unit: "edges".to_string(),
        title,
        at,
        notes,
        body: vec![format!("layers, lowest first: {}", order.join(" ◀ "))],
    }
}

/// Deterministic greedy layering heuristic matching PatternVoid/unknot (`src/rules/graph.ts:56-90`).
/// Ties break lexicographically on node name so ordering is independent of traversal order.
fn greedy_layering(comp: &[String], links: &[(String, String, Vec<CrossEdge>)]) -> Vec<String> {
    let mut out_deg: BTreeMap<&str, i64> = comp.iter().map(|n| (n.as_str(), 0)).collect();
    let mut in_deg: BTreeMap<&str, i64> = comp.iter().map(|n| (n.as_str(), 0)).collect();
    let mut from_map: FxHashMap<&str, Vec<(&str, i64)>> = FxHashMap::default();
    let mut to_map: FxHashMap<&str, Vec<(&str, i64)>> = FxHashMap::default();

    for (a, b, edges) in links {
        let weight = i64::try_from(edges.len()).expect("weight fits in i64");
        *out_deg.get_mut(a.as_str()).expect("node in SCC") += weight;
        *in_deg.get_mut(b.as_str()).expect("node in SCC") += weight;
        from_map
            .entry(a.as_str())
            .or_default()
            .push((b.as_str(), weight));
        to_map
            .entry(b.as_str())
            .or_default()
            .push((a.as_str(), weight));
    }

    let mut left: BTreeSet<&str> = comp.iter().map(String::as_str).collect();
    let mut low: Vec<String> = Vec::new();
    let mut high: Vec<String> = Vec::new();

    while !left.is_empty() {
        let mut sink: Option<&str> = None;
        let mut source: Option<&str> = None;
        let mut lightest: Option<&str> = None;

        for &node in &left {
            if out_deg[node] == 0 {
                sink = Some(node);
                break;
            }
            if source.is_none() && in_deg[node] == 0 {
                source = Some(node);
            }
            let diff = out_deg[node] - in_deg[node];
            let replace = match lightest {
                None => true,
                Some(best) => diff < out_deg[best] - in_deg[best],
            };
            if replace {
                lightest = Some(node);
            }
        }

        let pick = sink.or(source).or(lightest).expect("left is non-empty");
        if sink.is_none() && source.is_some() {
            high.insert(0, pick.to_string());
        } else {
            low.push(pick.to_string());
        }
        left.remove(pick);

        if let Some(outgoing) = from_map.get(pick) {
            for &(target, weight) in outgoing {
                if left.contains(target) {
                    *in_deg.get_mut(target).expect("node exists") -= weight;
                }
            }
        }
        if let Some(incoming) = to_map.get(pick) {
            for &(origin, weight) in incoming {
                if left.contains(origin) {
                    *out_deg.get_mut(origin).expect("node exists") -= weight;
                }
            }
        }
    }

    low.extend(high);
    low
}

pub fn run_import_cycles(model: &Model) -> Vec<Finding> {
    let spec = find_rule("import-cycle").expect("import-cycle spec exists");
    let mut findings = Vec::new();
    for language in Language::ALL {
        if !spec.supports(language) {
            continue;
        }
        findings.extend(import_cycles_for_language(model, language));
    }
    findings
}

fn import_cycles_for_language(model: &Model, language: Language) -> Vec<Finding> {
    let mut all_files: BTreeSet<String> = BTreeSet::new();
    let mut file_adj: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
    let mut edge_lines: BTreeMap<(String, String), u32> = BTreeMap::new();
    let mut file_to_node: FxHashMap<String, String> = FxHashMap::default();

    for file in &model.files {
        if file.language == language {
            all_files.insert(file.rel_path.clone());
        }
    }
    for edge in &model.edges {
        if !is_dependency_edge(edge.kind) {
            continue;
        }
        let from_file = model.file(edge.from_file);
        let to_file = model.file(edge.to_file);
        if from_file.language != language || to_file.language != language {
            continue;
        }
        if from_file.id == to_file.id {
            continue;
        }
        file_to_node
            .entry(from_file.rel_path.clone())
            .or_insert_with(|| model.node(edge.from_node).key.clone());
        file_to_node
            .entry(to_file.rel_path.clone())
            .or_insert_with(|| model.node(edge.to_node).key.clone());
        file_adj
            .entry(from_file.rel_path.clone())
            .or_default()
            .insert(to_file.rel_path.clone());
        let line_entry = edge_lines
            .entry((from_file.rel_path.clone(), to_file.rel_path.clone()))
            .or_insert(edge.line);
        if edge.line < *line_entry {
            *line_entry = edge.line;
        }
    }

    let mut findings = Vec::new();
    for comp in compute_sccs(&all_files, &file_adj) {
        let inside: FxHashSet<&str> = comp.iter().map(String::as_str).collect();
        let mut mod_nodes: BTreeSet<String> = BTreeSet::new();
        let mut mod_adj: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();

        for from in &comp {
            let Some(targets) = file_adj.get(from) else {
                continue;
            };
            let from_mod = file_to_node.get(from).map(String::as_str).unwrap_or(".");
            for to in targets {
                if !inside.contains(to.as_str()) {
                    continue;
                }
                let to_mod = file_to_node.get(to).map(String::as_str).unwrap_or(".");
                if is_nested_module(language, from_mod, to_mod) {
                    continue;
                }
                mod_nodes.insert(from_mod.to_string());
                mod_nodes.insert(to_mod.to_string());
                mod_adj
                    .entry(from_mod.to_string())
                    .or_default()
                    .insert(to_mod.to_string());
            }
        }

        // If a module cycle explains the outer SCC, only report intra-module sub-cycles.
        if !compute_sccs(&mod_nodes, &mod_adj).is_empty() {
            let mut near_adj: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
            for from in &comp {
                let from_mod = file_to_node.get(from).map(String::as_str).unwrap_or(".");
                let Some(targets) = file_adj.get(from) else {
                    continue;
                };
                for to in targets {
                    let to_mod = file_to_node.get(to).map(String::as_str).unwrap_or(".");
                    if inside.contains(to.as_str()) && is_nested_module(language, from_mod, to_mod)
                    {
                        near_adj.entry(from.clone()).or_default().insert(to.clone());
                    }
                }
            }
            let comp_set: BTreeSet<String> = comp.iter().cloned().collect();
            for inner in compute_sccs(&comp_set, &near_adj) {
                findings.push(build_import_cycle_finding(
                    language,
                    inner,
                    &near_adj,
                    &edge_lines,
                ));
            }
            continue;
        }

        findings.push(build_import_cycle_finding(
            language,
            comp,
            &file_adj,
            &edge_lines,
        ));
    }
    findings
}

fn build_import_cycle_finding(
    language: Language,
    comp: Vec<String>,
    adj: &BTreeMap<String, BTreeSet<String>>,
    edge_lines: &BTreeMap<(String, String), u32>,
) -> Finding {
    let loop_files = shortest_loop(&comp, adj);
    let first = &loop_files[0];
    let second = &loop_files[1 % loop_files.len()];
    let first_line = edge_lines
        .get(&(first.clone(), second.clone()))
        .copied()
        .unwrap_or(1);
    let notes: Vec<String> = loop_files
        .iter()
        .enumerate()
        .map(|(i, f)| {
            let next = &loop_files[(i + 1) % loop_files.len()];
            format!("{f} imports {next}")
        })
        .collect();
    let mut body = Vec::new();
    if comp.len() > loop_files.len() {
        let preview: Vec<&str> = comp.iter().take(7).map(String::as_str).collect();
        let tail = if comp.len() > 7 {
            format!(", and {} more", comp.len() - 7)
        } else {
            String::new()
        };
        body.push(format!("in the cycle: {}{tail}", preview.join(", ")));
    }

    Finding {
        rule: "import-cycle".to_string(),
        language,
        key: comp.join(SEPARATOR),
        measure: u32::try_from(comp.len()).expect("cycle size fits in u32"),
        unit: "files".to_string(),
        title: format!("{} import each other", plural(comp.len(), "file", "files")),
        at: format!("{first}:{first_line}"),
        notes,
        body,
    }
}

fn shortest_loop(comp: &[String], adj: &BTreeMap<String, BTreeSet<String>>) -> Vec<String> {
    let inside: FxHashSet<&str> = comp.iter().map(String::as_str).collect();
    let mut best: Option<Vec<String>> = None;

    for start in comp.iter().take(200) {
        let mut prev: FxHashMap<&str, &str> = FxHashMap::default();
        let mut queue: VecDeque<&str> = VecDeque::new();
        queue.push_back(start.as_str());

        'bfs: while let Some(v) = queue.pop_front() {
            let Some(neighbors) = adj.get(v) else {
                continue;
            };
            for w in neighbors {
                let w_str = w.as_str();
                if !inside.contains(w_str) {
                    continue;
                }
                if w_str == start.as_str() {
                    let mut path = vec![v.to_string()];
                    let mut cur = v;
                    while cur != start.as_str() {
                        cur = prev[cur];
                        path.push(cur.to_string());
                    }
                    path.reverse();
                    let is_shorter = best.as_ref().is_none_or(|b| path.len() < b.len());
                    if is_shorter {
                        best = Some(path);
                    }
                    break 'bfs;
                }
                if !prev.contains_key(w_str) {
                    prev.insert(w_str, v);
                    queue.push_back(w_str);
                }
            }
        }
        if best.as_ref().is_some_and(|b| b.len() == 2) {
            break;
        }
    }
    best.unwrap_or_else(|| comp.to_vec())
}

fn compute_sccs(
    nodes: &BTreeSet<String>,
    adj: &BTreeMap<String, BTreeSet<String>>,
) -> Vec<Vec<String>> {
    let mut graph = DiGraph::<String, ()>::new();
    let mut idx_map = FxHashMap::default();
    for node in nodes {
        let idx = graph.add_node(node.clone());
        idx_map.insert(node.as_str(), idx);
    }
    for (from, targets) in adj {
        let Some(&from_idx) = idx_map.get(from.as_str()) else {
            continue;
        };
        for to in targets {
            if let Some(&to_idx) = idx_map.get(to.as_str()) {
                graph.add_edge(from_idx, to_idx, ());
            }
        }
    }

    let mut sccs: Vec<Vec<String>> = tarjan_scc(&graph)
        .into_iter()
        .filter(|comp| comp.len() > 1)
        .map(|comp| {
            let mut names: Vec<String> = comp.into_iter().map(|idx| graph[idx].clone()).collect();
            names.sort();
            names
        })
        .collect();
    sccs.sort();
    sccs
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::{ImportEdge, PackageId};
    use std::path::PathBuf;

    #[test]
    fn module_cycle_measure_is_strictly_monotonic_on_added_edges() {
        let mut model = Model::new(PathBuf::from("/repo"));
        let a1 = model.add_file("src/a/one.ts", Language::Ts, PackageId(0), 10);
        let a2 = model.add_file("src/a/two.ts", Language::Ts, PackageId(0), 10);
        let b1 = model.add_file("src/b/one.ts", Language::Ts, PackageId(0), 10);
        let na = model.add_node("src/a", Language::Ts, None);
        let nb = model.add_node("src/b", Language::Ts, None);

        model.add_edge(ImportEdge {
            from_file: a1,
            to_file: b1,
            from_node: na,
            to_node: nb,
            kind: EdgeKind::Runtime,
            line: 1,
        });
        // Repeated statement between the same file pair does not inflate measure.
        model.add_edge(ImportEdge {
            from_file: a1,
            to_file: b1,
            from_node: na,
            to_node: nb,
            kind: EdgeKind::Runtime,
            line: 2,
        });
        model.add_edge(ImportEdge {
            from_file: b1,
            to_file: a1,
            from_node: nb,
            to_node: na,
            kind: EdgeKind::Runtime,
            line: 3,
        });

        let first = run_module_cycles(&model);
        assert_eq!(first.len(), 1);
        assert_eq!(first[0].key, "src/a <-> src/b");
        assert_eq!(first[0].measure, 2);
        assert_eq!(first[0].unit, "edges");

        // Adding a second file edge from A -> B strictly increases measure from 2 to 3.
        model.add_edge(ImportEdge {
            from_file: a2,
            to_file: b1,
            from_node: na,
            to_node: nb,
            kind: EdgeKind::Runtime,
            line: 4,
        });
        let second = run_module_cycles(&model);
        assert_eq!(second.len(), 1);
        assert_eq!(second[0].key, "src/a <-> src/b");
        assert_eq!(second[0].measure, 3);
    }

    #[test]
    fn rust_mod_decl_parent_child_does_not_create_cycle() {
        let mut model = Model::new(PathBuf::from("/repo"));
        let lib = model.add_file("src/lib.rs", Language::Rust, PackageId(0), 20);
        let child = model.add_file("src/modules.rs", Language::Rust, PackageId(0), 20);
        let n_root = model.add_node("crate", Language::Rust, Some(lib));
        let n_mod = model.add_node("crate::modules", Language::Rust, Some(child));

        model.add_edge(ImportEdge {
            from_file: lib,
            to_file: child,
            from_node: n_root,
            to_node: n_mod,
            kind: EdgeKind::ModDecl,
            line: 1,
        });
        model.add_edge(ImportEdge {
            from_file: child,
            to_file: lib,
            from_node: n_mod,
            to_node: n_root,
            kind: EdgeKind::Runtime,
            line: 5,
        });

        assert!(run_module_cycles(&model).is_empty());
        assert!(run_import_cycles(&model).is_empty());
    }

    #[test]
    fn ts_does_not_emit_import_cycle_while_zig_does() {
        let mut model = Model::new(PathBuf::from("/repo"));
        let ta = model.add_file("src/a.ts", Language::Ts, PackageId(0), 10);
        let tb = model.add_file("src/b.ts", Language::Ts, PackageId(0), 10);
        let nt = model.add_node("src", Language::Ts, None);
        model.add_edge(ImportEdge {
            from_file: ta,
            to_file: tb,
            from_node: nt,
            to_node: nt,
            kind: EdgeKind::Runtime,
            line: 1,
        });
        model.add_edge(ImportEdge {
            from_file: tb,
            to_file: ta,
            from_node: nt,
            to_node: nt,
            kind: EdgeKind::Runtime,
            line: 1,
        });

        let za = model.add_file("scripts/a.zig", Language::Zig, PackageId(1), 10);
        let zb = model.add_file("scripts/b.zig", Language::Zig, PackageId(1), 10);
        let nz = model.add_node("scripts", Language::Zig, None);
        model.add_edge(ImportEdge {
            from_file: za,
            to_file: zb,
            from_node: nz,
            to_node: nz,
            kind: EdgeKind::Runtime,
            line: 2,
        });
        model.add_edge(ImportEdge {
            from_file: zb,
            to_file: za,
            from_node: nz,
            to_node: nz,
            kind: EdgeKind::Runtime,
            line: 4,
        });

        let findings = run_import_cycles(&model);
        assert_eq!(findings.len(), 1);
        assert_eq!(findings[0].language, Language::Zig);
        assert_eq!(findings[0].key, "scripts/a.zig <-> scripts/b.zig");
        assert_eq!(findings[0].measure, 2);
    }
}
