use crate::model::{EdgeKind, FileId, Finding, Model, plural};
use crate::rules::{Language, find_rule};
use petgraph::algo::kosaraju_scc;
use petgraph::graph::DiGraph;
use rustc_hash::{FxHashMap, FxHashSet};
use std::collections::{BTreeMap, BTreeSet, VecDeque};

const SEPARATOR: &str = " <-> ";

type ModuleFilePairs = BTreeMap<(String, String), BTreeMap<(FileId, FileId), u32>>;
type ScopedFileKey = (String, String);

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
    let mut targets: BTreeSet<String> = BTreeSet::new();
    for node in &model.nodes {
        if node.language == language {
            targets.insert(node.target.clone());
        }
    }

    let mut out = Vec::new();
    for target in targets {
        out.extend(module_cycles_for_target(model, language, &target));
    }
    out
}

fn module_cycles_for_target(model: &Model, language: Language, target: &str) -> Vec<Finding> {
    let mut adj: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
    let mut file_pairs: ModuleFilePairs = BTreeMap::new();
    let mut all_nodes: BTreeSet<String> = BTreeSet::new();

    for edge in &model.edges {
        if !is_dependency_edge(edge.kind) {
            continue;
        }
        let from_node = model.node(edge.from_node);
        let to_node = model.node(edge.to_node);
        if from_node.language != language
            || to_node.language != language
            || from_node.target != target
            || to_node.target != target
        {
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
        record_min_line(
            &mut file_pairs,
            &from_node.key,
            &to_node.key,
            edge.from_file,
            edge.to_file,
            edge.line,
        );
    }

    let sccs = compute_sccs(&all_nodes, &adj);
    sccs.into_iter()
        .map(|comp| build_module_cycle_finding(model, language, comp, &adj, &file_pairs))
        .collect()
}

fn record_min_line(
    file_pairs: &mut ModuleFilePairs,
    from_key: &str,
    to_key: &str,
    from_file: FileId,
    to_file: FileId,
    line: u32,
) {
    let pair_map = file_pairs
        .entry((from_key.to_string(), to_key.to_string()))
        .or_default();
    let entry = pair_map.entry((from_file, to_file)).or_insert(line);
    if line < *entry {
        *entry = line;
    }
}

fn build_module_cycle_finding(
    model: &Model,
    language: Language,
    comp: Vec<String>,
    adj: &BTreeMap<String, BTreeSet<String>>,
    file_pairs: &ModuleFilePairs,
) -> Finding {
    let inside: FxHashSet<&str> = comp.iter().map(String::as_str).collect();
    let mut links: Vec<(String, String, Vec<CrossEdge>)> = Vec::new();
    let mut distinct_pairs: BTreeSet<(FileId, FileId)> = BTreeSet::new();

    for a in &comp {
        let Some(targets) = adj.get(a) else {
            continue;
        };
        for b in targets {
            if a == b || !inside.contains(b.as_str()) {
                continue;
            }
            let Some(pairs) = file_pairs.get(&(a.clone(), b.clone())) else {
                continue;
            };
            let mut edges = collect_cross_edges(model, pairs, &mut distinct_pairs);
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
        .filter(|(a, b, _)| rank[a.as_str()] < rank[b.as_str()])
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

fn collect_cross_edges(
    model: &Model,
    pairs: &BTreeMap<(FileId, FileId), u32>,
    distinct_pairs: &mut BTreeSet<(FileId, FileId)>,
) -> Vec<CrossEdge> {
    let mut edges = Vec::with_capacity(pairs.len());
    for (&(from_id, to_id), &line) in pairs {
        distinct_pairs.insert((from_id, to_id));
        edges.push(CrossEdge {
            from_file: model.file(from_id).rel_path.clone(),
            to_file: model.file(to_id).rel_path.clone(),
            line,
        });
    }
    edges
}

/// Deterministic greedy layering heuristic that places sinks lowest and sources highest.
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
        let (pick, place_high) = pick_layer_node(&left, &out_deg, &in_deg);
        if place_high {
            high.insert(0, pick.to_string());
        } else {
            low.push(pick.to_string());
        }
        left.remove(pick);
        decrement_neighbors(pick, &left, &from_map, &mut in_deg);
        decrement_neighbors(pick, &left, &to_map, &mut out_deg);
    }

    low.extend(high);
    low
}

fn pick_layer_node<'a>(
    left: &BTreeSet<&'a str>,
    out_deg: &BTreeMap<&'a str, i64>,
    in_deg: &BTreeMap<&'a str, i64>,
) -> (&'a str, bool) {
    let mut source: Option<&'a str> = None;
    let mut lightest: Option<&'a str> = None;

    for &node in left {
        if out_deg[node] == 0 {
            return (node, false);
        }
        if source.is_none() && in_deg[node] == 0 {
            source = Some(node);
        }
        let diff = out_deg[node] - in_deg[node];
        let replace = lightest.is_none_or(|best| diff < out_deg[best] - in_deg[best]);
        if replace {
            lightest = Some(node);
        }
    }

    if let Some(src) = source {
        return (src, true);
    }
    (lightest.expect("left is non-empty"), false)
}

fn decrement_neighbors<'a>(
    pick: &'a str,
    left: &BTreeSet<&'a str>,
    neighbors: &FxHashMap<&'a str, Vec<(&'a str, i64)>>,
    degrees: &mut BTreeMap<&'a str, i64>,
) {
    let Some(list) = neighbors.get(pick) else {
        return;
    };
    for &(neighbor, weight) in list {
        if left.contains(neighbor) {
            *degrees.get_mut(neighbor).expect("node exists") -= weight;
        }
    }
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
    let mut targets: BTreeSet<String> = BTreeSet::new();
    for node in &model.nodes {
        if node.language == language {
            targets.insert(node.target.clone());
        }
    }

    let mut findings = Vec::new();
    for target in targets {
        findings.extend(import_cycles_for_target(model, language, &target));
    }
    findings
}

fn import_cycles_for_target(model: &Model, language: Language, target: &str) -> Vec<Finding> {
    // Vertices are `(logical_module_key, rel_path)` within a single `target` so distinct targets
    // or distinct logical module mounts of the same physical file never collide or depend on edge order.
    let mut all_vertices: BTreeSet<ScopedFileKey> = BTreeSet::new();
    let mut adj: BTreeMap<ScopedFileKey, BTreeSet<ScopedFileKey>> = BTreeMap::new();
    let mut edge_lines: BTreeMap<(ScopedFileKey, ScopedFileKey), u32> = BTreeMap::new();

    for edge in &model.edges {
        if !is_dependency_edge(edge.kind) {
            continue;
        }
        let from_file = model.file(edge.from_file);
        let to_file = model.file(edge.to_file);
        let from_node = model.node(edge.from_node);
        let to_node = model.node(edge.to_node);
        if from_file.language != language
            || to_file.language != language
            || from_node.target != target
            || to_node.target != target
            || from_file.id == to_file.id
        {
            continue;
        }
        let from_v = (from_node.key.clone(), from_file.rel_path.clone());
        let to_v = (to_node.key.clone(), to_file.rel_path.clone());
        all_vertices.insert(from_v.clone());
        all_vertices.insert(to_v.clone());
        adj.entry(from_v.clone()).or_default().insert(to_v.clone());
        let line_entry = edge_lines.entry((from_v, to_v)).or_insert(edge.line);
        if edge.line < *line_entry {
            *line_entry = edge.line;
        }
    }

    let mut findings = Vec::new();
    for comp in compute_sccs(&all_vertices, &adj) {
        if has_explaining_module_cycle(language, &comp, &adj) {
            let near_adj = filter_nested_edges(language, &comp, &adj);
            let comp_set: BTreeSet<ScopedFileKey> = comp.iter().cloned().collect();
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
            &adj,
            &edge_lines,
        ));
    }
    findings
}

fn has_explaining_module_cycle(
    language: Language,
    comp: &[ScopedFileKey],
    adj: &BTreeMap<ScopedFileKey, BTreeSet<ScopedFileKey>>,
) -> bool {
    let inside: FxHashSet<&ScopedFileKey> = comp.iter().collect();
    let mut mod_nodes: BTreeSet<String> = BTreeSet::new();
    let mut mod_adj: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();

    for from in comp {
        let Some(targets) = adj.get(from) else {
            continue;
        };
        for to in targets {
            if !inside.contains(to) || is_nested_module(language, &from.0, &to.0) {
                continue;
            }
            mod_nodes.insert(from.0.clone());
            mod_nodes.insert(to.0.clone());
            mod_adj
                .entry(from.0.clone())
                .or_default()
                .insert(to.0.clone());
        }
    }
    !compute_sccs(&mod_nodes, &mod_adj).is_empty()
}

fn filter_nested_edges(
    language: Language,
    comp: &[ScopedFileKey],
    adj: &BTreeMap<ScopedFileKey, BTreeSet<ScopedFileKey>>,
) -> BTreeMap<ScopedFileKey, BTreeSet<ScopedFileKey>> {
    let inside: FxHashSet<&ScopedFileKey> = comp.iter().collect();
    let mut near: BTreeMap<ScopedFileKey, BTreeSet<ScopedFileKey>> = BTreeMap::new();

    for from in comp {
        let Some(targets) = adj.get(from) else {
            continue;
        };
        for to in targets {
            if inside.contains(to) && is_nested_module(language, &from.0, &to.0) {
                near.entry(from.clone()).or_default().insert(to.clone());
            }
        }
    }
    near
}

fn build_import_cycle_finding(
    language: Language,
    comp: Vec<ScopedFileKey>,
    adj: &BTreeMap<ScopedFileKey, BTreeSet<ScopedFileKey>>,
    edge_lines: &BTreeMap<(ScopedFileKey, ScopedFileKey), u32>,
) -> Finding {
    let loop_vertices = shortest_loop(&comp, adj);
    let first = &loop_vertices[0];
    let second = &loop_vertices[1 % loop_vertices.len()];
    let first_line = edge_lines
        .get(&(first.clone(), second.clone()))
        .copied()
        .unwrap_or(1);

    let notes: Vec<String> = loop_vertices
        .iter()
        .enumerate()
        .map(|(i, v)| {
            let next = &loop_vertices[(i + 1) % loop_vertices.len()];
            format!("{} imports {}", v.1, next.1)
        })
        .collect();

    let mut unique_files: Vec<String> = comp.iter().map(|v| v.1.clone()).collect();
    unique_files.sort();
    unique_files.dedup();

    let mut body = Vec::new();
    if unique_files.len() > loop_vertices.len() {
        let preview: Vec<&str> = unique_files.iter().take(7).map(String::as_str).collect();
        let tail = if unique_files.len() > 7 {
            format!(", and {} more", unique_files.len() - 7)
        } else {
            String::new()
        };
        body.push(format!("in the cycle: {}{tail}", preview.join(", ")));
    }

    Finding {
        rule: "import-cycle".to_string(),
        language,
        key: unique_files.join(SEPARATOR),
        measure: u32::try_from(unique_files.len()).expect("cycle size fits in u32"),
        unit: "files".to_string(),
        title: format!(
            "{} import each other",
            plural(unique_files.len(), "file", "files")
        ),
        at: format!("{}:{first_line}", first.1),
        notes,
        body,
    }
}

fn shortest_loop<K: Ord + Clone + std::hash::Hash>(
    comp: &[K],
    adj: &BTreeMap<K, BTreeSet<K>>,
) -> Vec<K> {
    let inside: FxHashSet<&K> = comp.iter().collect();
    let mut best: Option<Vec<K>> = None;

    for start in comp.iter().take(200) {
        let Some(path) = bfs_shortest_cycle_from(start, &inside, adj) else {
            continue;
        };
        if best.as_ref().is_none_or(|b| path.len() < b.len()) {
            best = Some(path);
        }
        if best.as_ref().is_some_and(|b| b.len() == 2) {
            break;
        }
    }
    best.unwrap_or_else(|| comp.to_vec())
}

fn bfs_shortest_cycle_from<K: Ord + Clone + std::hash::Hash>(
    start: &K,
    inside: &FxHashSet<&K>,
    adj: &BTreeMap<K, BTreeSet<K>>,
) -> Option<Vec<K>> {
    let mut prev: FxHashMap<&K, &K> = FxHashMap::default();
    let mut queue: VecDeque<&K> = VecDeque::new();
    queue.push_back(start);

    while let Some(v) = queue.pop_front() {
        let Some(neighbors) = adj.get(v) else {
            continue;
        };
        for w in neighbors {
            if !inside.contains(w) {
                continue;
            }
            if w == start {
                return Some(reconstruct_cycle(start, v, &prev));
            }
            if !prev.contains_key(w) {
                prev.insert(w, v);
                queue.push_back(w);
            }
        }
    }
    None
}

fn reconstruct_cycle<K: Eq + Clone + std::hash::Hash>(
    start: &K,
    end: &K,
    prev: &FxHashMap<&K, &K>,
) -> Vec<K> {
    let mut path = vec![end.clone()];
    let mut cur = end;
    while cur != start {
        cur = prev[cur];
        path.push(cur.clone());
    }
    path.reverse();
    path
}

/// Iterative Kosaraju SCC so deep acyclic graphs never overflow the call stack.
fn compute_sccs<K: Ord + Clone + std::hash::Hash>(
    nodes: &BTreeSet<K>,
    adj: &BTreeMap<K, BTreeSet<K>>,
) -> Vec<Vec<K>> {
    let mut graph = DiGraph::<K, ()>::new();
    let mut idx_map = FxHashMap::default();
    for node in nodes {
        let idx = graph.add_node(node.clone());
        idx_map.insert(node, idx);
    }
    for (from, targets) in adj {
        let Some(&from_idx) = idx_map.get(from) else {
            continue;
        };
        for to in targets {
            if let Some(&to_idx) = idx_map.get(to) {
                graph.add_edge(from_idx, to_idx, ());
            }
        }
    }

    let mut sccs: Vec<Vec<K>> = kosaraju_scc(&graph)
        .into_iter()
        .filter(|comp| comp.len() > 1)
        .map(|comp| {
            let mut items: Vec<K> = comp.into_iter().map(|idx| graph[idx].clone()).collect();
            items.sort();
            items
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
        let n_root = model.add_scoped_node("lib", "crate", Language::Rust, Some(lib));
        let n_mod = model.add_scoped_node("lib", "crate::modules", Language::Rust, Some(child));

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
    fn separate_rust_targets_never_form_false_import_cycle_in_any_order() {
        for reverse in [false, true] {
            let mut model = Model::new(PathBuf::from("/repo"));
            let fa = model.add_file("src/a.rs", Language::Rust, PackageId(0), 10);
            let fb = model.add_file("src/b.rs", Language::Rust, PackageId(0), 10);
            let bin_a = model.add_scoped_node("bin:tool", "crate::a", Language::Rust, Some(fa));
            let bin_b = model.add_scoped_node("bin:tool", "crate::b", Language::Rust, Some(fb));
            let lib_a = model.add_scoped_node("lib", "crate::a", Language::Rust, Some(fa));
            let lib_b = model.add_scoped_node("lib", "crate::b", Language::Rust, Some(fb));

            let e1 = ImportEdge {
                from_file: fa,
                to_file: fb,
                from_node: bin_a,
                to_node: bin_b,
                kind: EdgeKind::Runtime,
                line: 1,
            };
            let e2 = ImportEdge {
                from_file: fb,
                to_file: fa,
                from_node: lib_b,
                to_node: lib_a,
                kind: EdgeKind::Runtime,
                line: 2,
            };
            if reverse {
                model.add_edge(e2);
                model.add_edge(e1);
            } else {
                model.add_edge(e1);
                model.add_edge(e2);
            }

            assert!(run_module_cycles(&model).is_empty());
            assert!(run_import_cycles(&model).is_empty());
        }
    }

    #[test]
    fn deep_acyclic_graph_does_not_overflow_small_stack() {
        let handle = std::thread::Builder::new()
            .stack_size(1024 * 1024)
            .spawn(|| {
                let mut model = Model::new(PathBuf::from("/repo"));
                let count = 10_000usize;
                let mut files = Vec::with_capacity(count);
                let mut nodes = Vec::with_capacity(count);
                for i in 0..count {
                    let file =
                        model.add_file(format!("src/m{i}/index.ts"), Language::Ts, PackageId(0), 5);
                    let node = model.add_node(format!("src/m{i}"), Language::Ts, None);
                    files.push(file);
                    nodes.push(node);
                }
                for i in 0..(count - 1) {
                    model.add_edge(ImportEdge {
                        from_file: files[i],
                        to_file: files[i + 1],
                        from_node: nodes[i],
                        to_node: nodes[i + 1],
                        kind: EdgeKind::Runtime,
                        line: 1,
                    });
                }
                assert!(run_module_cycles(&model).is_empty());
            })
            .expect("spawn thread");
        handle
            .join()
            .expect("deep chain completes without stack overflow");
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
