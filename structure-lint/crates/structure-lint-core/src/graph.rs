use crate::model::{
    EdgeKind, FileId, Finding, ImportEdge, Model, dir_of, escape_key_atom, plural, scoped_key,
};
use crate::rules::{Language, find_rule};
use petgraph::algo::kosaraju_scc;
use petgraph::graph::{DiGraph, NodeIndex};
use rustc_hash::{FxHashMap, FxHashSet};
use std::collections::{BTreeMap, BTreeSet, VecDeque};

const SEPARATOR: &str = " <-> ";

type ModuleFilePairs = FxHashMap<(usize, usize), FxHashMap<(FileId, FileId), u32>>;
type ModuleLink = (usize, usize, Vec<CrossEdge>);
type ScopedFileRef<'a> = (&'a str, &'a str);

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
struct CrossEdge {
    from_file: String,
    to_file: String,
    line: u32,
}

fn is_prefix_with_sep(haystack: &str, prefix: &str, sep: &str) -> bool {
    haystack
        .strip_prefix(prefix)
        .is_some_and(|rest| rest.starts_with(sep))
}

fn is_nested_module(language: Language, a: &str, b: &str) -> bool {
    if a == b {
        return true;
    }
    match language {
        Language::Rust => is_prefix_with_sep(a, b, "::") || is_prefix_with_sep(b, a, "::"),
        Language::Ts | Language::Go | Language::Zig => {
            a == "." || b == "." || is_prefix_with_sep(a, b, "/") || is_prefix_with_sep(b, a, "/")
        }
    }
}

fn join_cycle_members<S: AsRef<str>>(members: &[S]) -> String {
    members
        .iter()
        .map(|m| escape_key_atom(m.as_ref()))
        .collect::<Vec<_>>()
        .join(SEPARATOR)
}

fn has_multiple_physical_files(comp: &[usize], phys_file: &[usize]) -> bool {
    let Some(&first) = comp.first() else {
        return false;
    };
    let first_phys = phys_file[first];
    comp.iter().any(|&v| phys_file[v] != first_phys)
}

fn unique_physical_files<'a>(comp: &[usize], vertices: &[ScopedFileRef<'a>]) -> Vec<&'a str> {
    let mut files: Vec<&'a str> = comp.iter().map(|&v| vertices[v].1).collect();
    files.sort_unstable();
    files.dedup();
    files
}

fn is_dependency_edge(kind: EdgeKind) -> bool {
    !matches!(kind, EdgeKind::TypeOnly | EdgeKind::ModDecl)
}

#[derive(Clone, Copy)]
enum TargetEdges<'a> {
    All(&'a [ImportEdge]),
    Indexed(&'a [ImportEdge], &'a [u32]),
}

impl<'a> TargetEdges<'a> {
    fn iter(self) -> TargetEdgeIter<'a> {
        match self {
            TargetEdges::All(edges) => TargetEdgeIter::All(edges.iter()),
            TargetEdges::Indexed(edges, indices) => TargetEdgeIter::Indexed {
                edges,
                indices: indices.iter(),
            },
        }
    }
}

enum TargetEdgeIter<'a> {
    All(std::slice::Iter<'a, ImportEdge>),
    Indexed {
        edges: &'a [ImportEdge],
        indices: std::slice::Iter<'a, u32>,
    },
}

impl<'a> Iterator for TargetEdgeIter<'a> {
    type Item = &'a ImportEdge;

    fn next(&mut self) -> Option<Self::Item> {
        match self {
            TargetEdgeIter::All(iter) => iter.next(),
            TargetEdgeIter::Indexed { edges, indices } => {
                indices.next().map(|&idx| &edges[idx as usize])
            }
        }
    }
}

fn lang_bit(language: Language) -> u8 {
    1u8 << (language as u8)
}

fn single_target_summary(model: &Model) -> Option<(&str, u8)> {
    let mut only_target: Option<&str> = None;
    let mut lang_mask = 0u8;
    for node in &model.nodes {
        let target = node.target.as_str();
        if let Some(prev) = only_target
            && prev != target
        {
            return None;
        }
        only_target = Some(target);
        lang_mask |= lang_bit(node.language);
    }
    for file in &model.files {
        lang_mask |= lang_bit(file.language);
    }
    only_target.map(|target| (target, lang_mask))
}

struct TargetSlot {
    mod_langs: u8,
    imp_langs: u8,
    edges: Vec<u32>,
}

impl TargetSlot {
    fn new() -> Self {
        Self {
            mod_langs: 0,
            imp_langs: 0,
            edges: Vec::new(),
        }
    }
}

fn edge_matches_module<'a>(
    model: &'a Model,
    edge: &ImportEdge,
    language: Language,
    target: &str,
) -> Option<(&'a str, &'a str)> {
    if !is_dependency_edge(edge.kind) {
        return None;
    }
    let from_node = model.node(edge.from_node);
    let to_node = model.node(edge.to_node);
    if from_node.language != language
        || to_node.language != language
        || from_node.target != target
        || to_node.target != target
    {
        return None;
    }
    let from_key = from_node.key.as_str();
    let to_key = to_node.key.as_str();
    if is_nested_module(language, from_key, to_key) {
        return None;
    }
    Some((from_key, to_key))
}

fn edge_matches_import<'a>(
    model: &'a Model,
    edge: &ImportEdge,
    language: Language,
    target: &str,
) -> Option<(ScopedFileRef<'a>, ScopedFileRef<'a>)> {
    if !is_dependency_edge(edge.kind) {
        return None;
    }
    let from_node = model.node(edge.from_node);
    let to_node = model.node(edge.to_node);
    if from_node.target != target || to_node.target != target {
        return None;
    }
    let from_file = model.file(edge.from_file);
    let to_file = model.file(edge.to_file);
    if from_file.language != language || to_file.language != language {
        return None;
    }
    let from_v = (from_node.key.as_str(), from_file.rel_path.as_str());
    let to_v = (to_node.key.as_str(), to_file.rel_path.as_str());
    if from_v == to_v {
        return None;
    }
    Some((from_v, to_v))
}

fn index_multi_target_edges<'a>(
    model: &'a Model,
    include_module: bool,
    include_import: bool,
) -> BTreeMap<&'a str, TargetSlot> {
    let mod_spec = find_rule("module-cycle").expect("module-cycle spec exists");
    let imp_spec = find_rule("import-cycle").expect("import-cycle spec exists");
    let mut by_target: BTreeMap<&'a str, TargetSlot> = BTreeMap::new();

    for (idx, edge) in model.edges.iter().enumerate() {
        if !is_dependency_edge(edge.kind) {
            continue;
        }
        let from_node = model.node(edge.from_node);
        let to_node = model.node(edge.to_node);
        if from_node.target != to_node.target {
            continue;
        }
        let mod_ok = include_module
            && from_node.language == to_node.language
            && mod_spec.supports(from_node.language)
            && !is_nested_module(from_node.language, &from_node.key, &to_node.key);
        let from_file = model.file(edge.from_file);
        let to_file = model.file(edge.to_file);
        let imp_ok = include_import
            && from_file.language == to_file.language
            && imp_spec.supports(from_file.language)
            && (from_node.key != to_node.key || from_file.rel_path != to_file.rel_path);
        if !mod_ok && !imp_ok {
            continue;
        }
        let slot = by_target
            .entry(from_node.target.as_str())
            .or_insert_with(TargetSlot::new);
        if mod_ok {
            slot.mod_langs |= lang_bit(from_node.language);
        }
        if imp_ok {
            slot.imp_langs |= lang_bit(from_file.language);
        }
        slot.edges
            .push(u32::try_from(idx).expect("edge index fits in u32"));
    }
    by_target
}

fn run_single_target_cycles(
    model: &Model,
    target: &str,
    lang_mask: u8,
    include_module: bool,
    include_import: bool,
) -> Vec<Finding> {
    let mod_spec = find_rule("module-cycle").expect("module-cycle spec exists");
    let imp_spec = find_rule("import-cycle").expect("import-cycle spec exists");
    let edges = TargetEdges::All(&model.edges);
    let mut findings = Vec::new();
    for language in Language::ALL {
        if include_module && (lang_mask & lang_bit(language)) != 0 && mod_spec.supports(language) {
            findings.extend(module_cycles_for_target(model, language, target, edges));
        }
    }
    for language in Language::ALL {
        if include_import && (lang_mask & lang_bit(language)) != 0 && imp_spec.supports(language) {
            findings.extend(import_cycles_for_target(model, language, target, edges));
        }
    }
    findings
}

fn run_target_slot_cycles(
    model: &Model,
    target: &str,
    slot: &TargetSlot,
    module_out: &mut Vec<Finding>,
    import_out: &mut Vec<Finding>,
) {
    let edges = TargetEdges::Indexed(&model.edges, &slot.edges);
    for language in Language::ALL {
        let bit = lang_bit(language);
        if (slot.mod_langs & bit) != 0 {
            module_out.extend(module_cycles_for_target(model, language, target, edges));
        }
        if (slot.imp_langs & bit) != 0 {
            import_out.extend(import_cycles_for_target(model, language, target, edges));
        }
    }
}

/// Evaluates `module-cycle` and/or `import-cycle` using one compact shared target index.
pub fn run_cycle_rules(model: &Model, include_module: bool, include_import: bool) -> Vec<Finding> {
    if (!include_module && !include_import) || model.edges.is_empty() {
        return Vec::new();
    }
    if let Some((target, lang_mask)) = single_target_summary(model) {
        return run_single_target_cycles(model, target, lang_mask, include_module, include_import);
    }
    let by_target = index_multi_target_edges(model, include_module, include_import);
    let mut module_findings = Vec::new();
    let mut import_findings = Vec::new();
    for (target, slot) in &by_target {
        run_target_slot_cycles(
            model,
            target,
            slot,
            &mut module_findings,
            &mut import_findings,
        );
    }
    module_findings.extend(import_findings);
    module_findings
}

pub fn run_module_cycles(model: &Model) -> Vec<Finding> {
    run_cycle_rules(model, true, false)
}

struct CanonicalTopology<T> {
    items: Vec<T>,
    id_of: FxHashMap<T, usize>,
    adj: Vec<Vec<usize>>,
}

fn canonicalize_topology<T: Ord + Copy + std::hash::Hash>(
    raw_items: Vec<T>,
    mut id_of: FxHashMap<T, usize>,
    raw_edges: FxHashSet<(usize, usize)>,
) -> CanonicalTopology<T> {
    let n = raw_items.len();
    let mut order: Vec<usize> = (0..n).collect();
    order.sort_unstable_by(|&a, &b| raw_items[a].cmp(&raw_items[b]));
    let mut remap = vec![0usize; n];
    let mut items = Vec::with_capacity(n);
    for (canon, &raw) in order.iter().enumerate() {
        remap[raw] = canon;
        items.push(raw_items[raw]);
    }
    for slot in id_of.values_mut() {
        *slot = remap[*slot];
    }

    let mut adj: Vec<Vec<usize>> = vec![Vec::new(); n];
    for (raw_u, raw_v) in raw_edges {
        adj[remap[raw_u]].push(remap[raw_v]);
    }
    for neighbors in &mut adj {
        neighbors.sort_unstable();
    }
    CanonicalTopology { items, id_of, adj }
}

fn intern_item<T: Eq + Copy + std::hash::Hash>(
    item: T,
    id_of: &mut FxHashMap<T, usize>,
    items: &mut Vec<T>,
) -> usize {
    if let Some(&id) = id_of.get(&item) {
        return id;
    }
    let id = items.len();
    items.push(item);
    id_of.insert(item, id);
    id
}

fn mark_scc_membership(num_nodes: usize, sccs: &[Vec<usize>]) -> Vec<usize> {
    let mut scc_of = vec![usize::MAX; num_nodes];
    for (scc_idx, comp) in sccs.iter().enumerate() {
        for &v in comp {
            scc_of[v] = scc_idx;
        }
    }
    scc_of
}

fn collect_scc_module_file_pairs(
    model: &Model,
    language: Language,
    target: &str,
    edges: TargetEdges<'_>,
    id_of: &FxHashMap<&str, usize>,
    scc_of: &[usize],
) -> ModuleFilePairs {
    let mut file_pairs: ModuleFilePairs = FxHashMap::default();
    for edge in edges.iter() {
        let Some((from_key, to_key)) = edge_matches_module(model, edge, language, target) else {
            continue;
        };
        let u = id_of[from_key];
        let v = id_of[to_key];
        if scc_of[u] != usize::MAX && scc_of[u] == scc_of[v] {
            record_min_line(
                &mut file_pairs,
                u,
                v,
                edge.from_file,
                edge.to_file,
                edge.line,
            );
        }
    }
    file_pairs
}

fn module_cycles_for_target(
    model: &Model,
    language: Language,
    target: &str,
    edges: TargetEdges<'_>,
) -> Vec<Finding> {
    let mut id_of: FxHashMap<&str, usize> = FxHashMap::default();
    let mut raw_names: Vec<&str> = Vec::new();
    let mut raw_edges: FxHashSet<(usize, usize)> = FxHashSet::default();

    for edge in edges.iter() {
        let Some((from_key, to_key)) = edge_matches_module(model, edge, language, target) else {
            continue;
        };
        let u = intern_item(from_key, &mut id_of, &mut raw_names);
        let v = intern_item(to_key, &mut id_of, &mut raw_names);
        raw_edges.insert((u, v));
    }
    if raw_edges.is_empty() {
        return Vec::new();
    }

    let topo = canonicalize_topology(raw_names, id_of, raw_edges);
    let sccs = compute_sccs_indexed(topo.items.len(), &topo.adj);
    if sccs.is_empty() {
        return Vec::new();
    }

    let scc_of = mark_scc_membership(topo.items.len(), &sccs);
    let file_pairs =
        collect_scc_module_file_pairs(model, language, target, edges, &topo.id_of, &scc_of);
    let ctx = ModuleTargetCtx {
        model,
        language,
        target,
        names: &topo.items,
        adj: &topo.adj,
        file_pairs: &file_pairs,
    };
    let mut local_of = vec![usize::MAX; topo.items.len()];
    let mut findings = Vec::with_capacity(sccs.len());
    for comp in sccs {
        findings.push(build_module_cycle_finding(&ctx, &comp, &mut local_of));
    }
    findings
}

struct ModuleTargetCtx<'a> {
    model: &'a Model,
    language: Language,
    target: &'a str,
    names: &'a [&'a str],
    adj: &'a [Vec<usize>],
    file_pairs: &'a ModuleFilePairs,
}

fn dedup_adj(adj: &mut [Vec<usize>]) {
    for neighbors in adj {
        neighbors.sort_unstable();
        neighbors.dedup();
    }
}

fn record_min_line(
    file_pairs: &mut ModuleFilePairs,
    from_id: usize,
    to_id: usize,
    from_file: FileId,
    to_file: FileId,
    line: u32,
) {
    let pair_map = file_pairs.entry((from_id, to_id)).or_default();
    let entry = pair_map.entry((from_file, to_file)).or_insert(line);
    if line < *entry {
        *entry = line;
    }
}

fn collect_module_links_from(
    ctx: &ModuleTargetCtx<'_>,
    local_a: usize,
    u: usize,
    local_of: &[usize],
    links: &mut Vec<ModuleLink>,
    distinct_pairs: &mut FxHashSet<(FileId, FileId)>,
) {
    for &v in &ctx.adj[u] {
        let local_b = local_of[v];
        if local_b == usize::MAX || local_a == local_b {
            continue;
        }
        let Some(pairs) = ctx.file_pairs.get(&(u, v)) else {
            continue;
        };
        let mut edges = collect_cross_edges(ctx.model, pairs, distinct_pairs);
        edges.sort();
        links.push((local_a, local_b, edges));
    }
}

fn collect_module_links(
    ctx: &ModuleTargetCtx<'_>,
    comp: &[usize],
    local_of: &mut [usize],
) -> (Vec<ModuleLink>, FxHashSet<(FileId, FileId)>) {
    for (local_idx, &global_id) in comp.iter().enumerate() {
        local_of[global_id] = local_idx;
    }

    let mut links = Vec::new();
    let mut distinct_pairs = FxHashSet::default();
    for (local_a, &u) in comp.iter().enumerate() {
        collect_module_links_from(ctx, local_a, u, local_of, &mut links, &mut distinct_pairs);
    }

    for &global_id in comp {
        local_of[global_id] = usize::MAX;
    }
    (links, distinct_pairs)
}

fn build_module_cycle_finding(
    ctx: &ModuleTargetCtx<'_>,
    comp: &[usize],
    local_of: &mut [usize],
) -> Finding {
    let (links, distinct_pairs) = collect_module_links(ctx, comp, local_of);

    let order = greedy_layering(comp.len(), &links);
    let mut rank = vec![0usize; comp.len()];
    for (pos, &local_idx) in order.iter().enumerate() {
        rank[local_idx] = pos;
    }

    let mut back_links: Vec<&ModuleLink> = links
        .iter()
        .filter(|(a, b, _)| rank[*a] < rank[*b])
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

    let comp_names: Vec<&str> = comp.iter().map(|&id| ctx.names[id]).collect();
    let ordered_names: Vec<&str> = order.iter().map(|&local| ctx.names[comp[local]]).collect();

    Finding {
        rule: "module-cycle".to_string(),
        language: ctx.language,
        key: scoped_key(ctx.language, ctx.target, join_cycle_members(&comp_names)),
        measure,
        unit: "edges".to_string(),
        title,
        at,
        notes,
        body: vec![format!(
            "layers, lowest first: {}",
            ordered_names.join(" ◀ ")
        )],
    }
}

fn collect_cross_edges(
    model: &Model,
    pairs: &FxHashMap<(FileId, FileId), u32>,
    distinct_pairs: &mut FxHashSet<(FileId, FileId)>,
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

struct LayerState {
    out_deg: Vec<i64>,
    in_deg: Vec<i64>,
    alive: Vec<bool>,
    sinks: BTreeSet<usize>,
    sources: BTreeSet<usize>,
    by_diff: BTreeSet<(i64, usize)>,
}

impl LayerState {
    fn new(n: usize, out_deg: Vec<i64>, in_deg: Vec<i64>) -> Self {
        let mut sinks = BTreeSet::new();
        let mut sources = BTreeSet::new();
        let mut by_diff = BTreeSet::new();
        for u in 0..n {
            if out_deg[u] == 0 {
                sinks.insert(u);
            }
            if in_deg[u] == 0 {
                sources.insert(u);
            }
            by_diff.insert((out_deg[u] - in_deg[u], u));
        }
        Self {
            out_deg,
            in_deg,
            alive: vec![true; n],
            sinks,
            sources,
            by_diff,
        }
    }

    fn pick_next(&self) -> (usize, bool) {
        if let Some(&u) = self.sinks.first() {
            return (u, false);
        }
        if let Some(&u) = self.sources.first() {
            return (u, true);
        }
        let &(_, u) = self.by_diff.first().expect("remaining nodes non-empty");
        (u, false)
    }

    fn remove_node(&mut self, u: usize) {
        self.alive[u] = false;
        if self.out_deg[u] == 0 {
            self.sinks.remove(&u);
        }
        if self.in_deg[u] == 0 {
            self.sources.remove(&u);
        }
        self.by_diff.remove(&(self.out_deg[u] - self.in_deg[u], u));
    }

    fn dec_in_degree(&mut self, v: usize, weight: i64) {
        if !self.alive[v] {
            return;
        }
        self.by_diff.remove(&(self.out_deg[v] - self.in_deg[v], v));
        if self.in_deg[v] == 0 {
            self.sources.remove(&v);
        }
        self.in_deg[v] -= weight;
        self.by_diff.insert((self.out_deg[v] - self.in_deg[v], v));
        if self.in_deg[v] == 0 {
            self.sources.insert(v);
        }
    }

    fn dec_out_degree(&mut self, v: usize, weight: i64) {
        if !self.alive[v] {
            return;
        }
        self.by_diff.remove(&(self.out_deg[v] - self.in_deg[v], v));
        if self.out_deg[v] == 0 {
            self.sinks.remove(&v);
        }
        self.out_deg[v] -= weight;
        self.by_diff.insert((self.out_deg[v] - self.in_deg[v], v));
        if self.out_deg[v] == 0 {
            self.sinks.insert(v);
        }
    }
}

/// Deterministic O((V + E) log V) greedy layering heuristic placing sinks lowest and sources
/// highest. Vertex indices `0..n` are assumed to be ordered lexicographically by module name, so
/// ties break identically to lexical order independent of traversal order.
fn greedy_layering(n: usize, links: &[ModuleLink]) -> Vec<usize> {
    let mut out_deg = vec![0i64; n];
    let mut in_deg = vec![0i64; n];
    let mut out_adj: Vec<Vec<(usize, i64)>> = vec![Vec::new(); n];
    let mut in_adj: Vec<Vec<(usize, i64)>> = vec![Vec::new(); n];

    for &(a, b, ref edges) in links {
        let weight = i64::try_from(edges.len()).expect("weight fits in i64");
        out_deg[a] += weight;
        in_deg[b] += weight;
        out_adj[a].push((b, weight));
        in_adj[b].push((a, weight));
    }

    let mut state = LayerState::new(n, out_deg, in_deg);
    let mut low = Vec::with_capacity(n);
    let mut high = Vec::new();

    for _ in 0..n {
        let (pick, place_high) = state.pick_next();
        if place_high {
            high.push(pick);
        } else {
            low.push(pick);
        }
        state.remove_node(pick);
        for &(neighbor, weight) in &out_adj[pick] {
            state.dec_in_degree(neighbor, weight);
        }
        for &(neighbor, weight) in &in_adj[pick] {
            state.dec_out_degree(neighbor, weight);
        }
    }

    high.reverse();
    low.extend(high);
    low
}

pub fn run_import_cycles(model: &Model) -> Vec<Finding> {
    run_cycle_rules(model, false, true)
}

fn collect_scc_import_lines(
    model: &Model,
    language: Language,
    target: &str,
    edges: TargetEdges<'_>,
    id_of: &FxHashMap<ScopedFileRef<'_>, usize>,
    scc_of: &[usize],
) -> FxHashMap<(usize, usize), u32> {
    let mut edge_lines: FxHashMap<(usize, usize), u32> = FxHashMap::default();
    for edge in edges.iter() {
        let Some((from_v, to_v)) = edge_matches_import(model, edge, language, target) else {
            continue;
        };
        let u = id_of[&from_v];
        let v = id_of[&to_v];
        if scc_of[u] == usize::MAX || scc_of[u] != scc_of[v] {
            continue;
        }
        let entry = edge_lines.entry((u, v)).or_insert(edge.line);
        *entry = (*entry).min(edge.line);
    }
    edge_lines
}

fn import_cycles_for_target(
    model: &Model,
    language: Language,
    target: &str,
    edges: TargetEdges<'_>,
) -> Vec<Finding> {
    // Vertices are `(logical_module_key, rel_path)` within a single `target` so distinct targets
    // or distinct logical module mounts of the same physical file never collide or depend on edge order.
    let mut id_of: FxHashMap<ScopedFileRef<'_>, usize> = FxHashMap::default();
    let mut raw_vertices: Vec<ScopedFileRef<'_>> = Vec::new();
    let mut raw_edges: FxHashSet<(usize, usize)> = FxHashSet::default();

    for edge in edges.iter() {
        let Some((from_v, to_v)) = edge_matches_import(model, edge, language, target) else {
            continue;
        };
        let u = intern_item(from_v, &mut id_of, &mut raw_vertices);
        let v = intern_item(to_v, &mut id_of, &mut raw_vertices);
        raw_edges.insert((u, v));
    }
    if raw_edges.is_empty() {
        return Vec::new();
    }

    let topo = canonicalize_topology(raw_vertices, id_of, raw_edges);
    let phys_file = intern_physical_files(&topo.items);
    let sccs: Vec<Vec<usize>> = compute_sccs_indexed(topo.items.len(), &topo.adj)
        .into_iter()
        .filter(|comp| has_multiple_physical_files(comp, &phys_file))
        .collect();
    if sccs.is_empty() {
        return Vec::new();
    }

    let scc_of = mark_scc_membership(topo.items.len(), &sccs);
    let edge_lines = collect_scc_import_lines(model, language, target, edges, &topo.id_of, &scc_of);
    let ctx = ImportTargetCtx {
        language,
        target,
        vertices: &topo.items,
        phys_file: &phys_file,
        adj: &topo.adj,
        edge_lines: &edge_lines,
    };
    let mut local_of = vec![usize::MAX; topo.items.len()];
    let mut findings = Vec::new();
    for comp in sccs {
        emit_unexplained_import_cycles(&ctx, &comp, &mut local_of, &mut findings);
    }
    findings
}

struct ImportTargetCtx<'a> {
    language: Language,
    target: &'a str,
    vertices: &'a [ScopedFileRef<'a>],
    phys_file: &'a [usize],
    adj: &'a [Vec<usize>],
    edge_lines: &'a FxHashMap<(usize, usize), u32>,
}

fn intern_physical_files(vertices: &[ScopedFileRef<'_>]) -> Vec<usize> {
    let mut path_ids: FxHashMap<&str, usize> = FxHashMap::default();
    let mut phys = Vec::with_capacity(vertices.len());
    for &(_, rel_path) in vertices {
        let next_id = path_ids.len();
        let id = *path_ids.entry(rel_path).or_insert(next_id);
        phys.push(id);
    }
    phys
}

fn emit_unexplained_import_cycles(
    ctx: &ImportTargetCtx<'_>,
    comp: &[usize],
    local_of: &mut [usize],
    findings: &mut Vec<Finding>,
) {
    let rem_adj = unexplained_edges_for_comp(ctx.language, ctx.vertices, comp, ctx.adj, local_of);
    let mut inner_local = vec![usize::MAX; comp.len()];
    for inner in compute_sccs_indexed(comp.len(), &rem_adj) {
        let inner_global: Vec<usize> = inner.iter().map(|&li| comp[li]).collect();
        if !has_multiple_physical_files(&inner_global, ctx.phys_file) {
            continue;
        }
        findings.push(build_import_cycle_finding(
            ctx,
            &inner,
            &inner_global,
            &rem_adj,
            &mut inner_local,
        ));
    }
}

struct CompEdgeCollector<'a> {
    language: Language,
    vertices: &'a [ScopedFileRef<'a>],
    edges: Vec<(usize, usize)>,
    mod_id_of: FxHashMap<&'a str, usize>,
    mod_edges: Vec<(usize, usize)>,
}

impl<'a> CompEdgeCollector<'a> {
    fn new(language: Language, vertices: &'a [ScopedFileRef<'a>]) -> Self {
        Self {
            language,
            vertices,
            edges: Vec::new(),
            mod_id_of: FxHashMap::default(),
            mod_edges: Vec::new(),
        }
    }

    fn push_neighbors(&mut self, la: usize, u: usize, neighbors: &[usize], local_of: &[usize]) {
        let from_mod = self.vertices[u].0;
        for &v in neighbors {
            let lb = local_of[v];
            if lb == usize::MAX {
                continue;
            }
            self.edges.push((la, lb));
            let to_mod = self.vertices[v].0;
            if is_nested_module(self.language, from_mod, to_mod) {
                continue;
            }
            let next_a = self.mod_id_of.len();
            let ma = *self.mod_id_of.entry(from_mod).or_insert(next_a);
            let next_b = self.mod_id_of.len();
            let mb = *self.mod_id_of.entry(to_mod).or_insert(next_b);
            self.mod_edges.push((ma, mb));
        }
    }
}

/// Removes only the edges inside `comp` that are already explained by a reported `module-cycle` SCC
/// (non-nested edges whose endpoints belong to the same module-level SCC). Unexplained cross-file
/// edges remain intact even when an unrelated same-file module cycle shares vertices with `comp`.
fn unexplained_edges_for_comp(
    language: Language,
    vertices: &[ScopedFileRef<'_>],
    comp: &[usize],
    adj: &[Vec<usize>],
    local_of: &mut [usize],
) -> Vec<Vec<usize>> {
    for (local_idx, &global_id) in comp.iter().enumerate() {
        local_of[global_id] = local_idx;
    }

    let mut collector = CompEdgeCollector::new(language, vertices);
    for (la, &u) in comp.iter().enumerate() {
        collector.push_neighbors(la, u, &adj[u], local_of);
    }
    for &global_id in comp {
        local_of[global_id] = usize::MAX;
    }

    let mod_scc_id = compute_module_scc_ids(collector.mod_id_of.len(), &collector.mod_edges);
    let mut remaining: Vec<Vec<usize>> = vec![Vec::new(); comp.len()];
    for (la, lb) in collector.edges {
        let from_mod = vertices[comp[la]].0;
        let to_mod = vertices[comp[lb]].0;
        let explained = !is_nested_module(language, from_mod, to_mod)
            && collector
                .mod_id_of
                .get(from_mod)
                .and_then(|&ma| mod_scc_id[ma])
                .is_some_and(|id| {
                    collector
                        .mod_id_of
                        .get(to_mod)
                        .and_then(|&mb| mod_scc_id[mb])
                        == Some(id)
                });
        if !explained {
            remaining[la].push(lb);
        }
    }
    remaining
}

fn compute_module_scc_ids(num_mods: usize, mod_edges: &[(usize, usize)]) -> Vec<Option<usize>> {
    if num_mods == 0 {
        return Vec::new();
    }
    let mut mod_adj: Vec<Vec<usize>> = vec![Vec::new(); num_mods];
    for &(ma, mb) in mod_edges {
        mod_adj[ma].push(mb);
    }
    dedup_adj(&mut mod_adj);
    let mut scc_id = vec![None; num_mods];
    for (idx, comp) in compute_sccs_indexed(num_mods, &mod_adj)
        .into_iter()
        .enumerate()
    {
        for m in comp {
            scc_id[m] = Some(idx);
        }
    }
    scc_id
}

fn format_import_cycle_key(
    language: Language,
    target: &str,
    comp: &[usize],
    vertices: &[ScopedFileRef<'_>],
) -> String {
    let needs_module_pairs = language == Language::Rust
        || !target.is_empty()
        || comp.iter().any(|&v| {
            let (module_key, rel_path) = vertices[v];
            module_key != dir_of(rel_path)
        });
    if needs_module_pairs {
        let mut pairs: Vec<(&str, &str)> = comp
            .iter()
            .map(|&v| {
                let (module_key, rel_path) = vertices[v];
                (rel_path, module_key)
            })
            .collect();
        pairs.sort_unstable();
        let raw = pairs
            .into_iter()
            .map(|(rel_path, module_key)| {
                format!(
                    "{} ({})",
                    escape_key_atom(rel_path),
                    escape_key_atom(module_key)
                )
            })
            .collect::<Vec<_>>()
            .join(SEPARATOR);
        return scoped_key(language, target, raw);
    }
    scoped_key(
        language,
        target,
        join_cycle_members(&unique_physical_files(comp, vertices)),
    )
}

fn collect_inner_neighbors(neighbors: &[usize], inner_slot: &[usize], out: &mut Vec<usize>) {
    for &next_local in neighbors {
        let next_slot = inner_slot[next_local];
        if next_slot != usize::MAX {
            out.push(next_slot);
        }
    }
}

fn build_import_cycle_finding(
    ctx: &ImportTargetCtx<'_>,
    inner_local_ids: &[usize],
    inner_global_ids: &[usize],
    rem_adj: &[Vec<usize>],
    inner_slot: &mut [usize],
) -> Finding {
    for (slot, &local_id) in inner_local_ids.iter().enumerate() {
        inner_slot[local_id] = slot;
    }
    let mut inner_adj: Vec<Vec<usize>> = vec![Vec::new(); inner_local_ids.len()];
    for (slot, &local_id) in inner_local_ids.iter().enumerate() {
        collect_inner_neighbors(&rem_adj[local_id], inner_slot, &mut inner_adj[slot]);
    }
    for &local_id in inner_local_ids {
        inner_slot[local_id] = usize::MAX;
    }

    let inner_phys: Vec<usize> = inner_global_ids.iter().map(|&g| ctx.phys_file[g]).collect();
    let loop_slots = shortest_cross_file_loop(&inner_adj, &inner_phys);
    let loop_globals: Vec<usize> = loop_slots.iter().map(|&s| inner_global_ids[s]).collect();
    let first_global = loop_globals[0];
    let second_global = loop_globals[1 % loop_globals.len()];
    let first_line = ctx
        .edge_lines
        .get(&(first_global, second_global))
        .copied()
        .unwrap_or(1);

    let notes: Vec<String> = loop_globals
        .iter()
        .enumerate()
        .map(|(i, &g)| {
            let v = ctx.vertices[g];
            let next = ctx.vertices[loop_globals[(i + 1) % loop_globals.len()]];
            if v.1 == next.1 {
                format!("{} ({}) imports {} ({})", v.1, v.0, next.1, next.0)
            } else {
                format!("{} imports {}", v.1, next.1)
            }
        })
        .collect();

    let unique_files = unique_physical_files(inner_global_ids, ctx.vertices);
    let loop_files = unique_physical_files(&loop_globals, ctx.vertices);

    let mut body = Vec::new();
    if unique_files.len() > loop_files.len() {
        let preview: Vec<&str> = unique_files.iter().take(7).copied().collect();
        let tail = if unique_files.len() > 7 {
            format!(", and {} more", unique_files.len() - 7)
        } else {
            String::new()
        };
        body.push(format!("in the cycle: {}{tail}", preview.join(", ")));
    }

    Finding {
        rule: "import-cycle".to_string(),
        language: ctx.language,
        key: format_import_cycle_key(ctx.language, ctx.target, inner_global_ids, ctx.vertices),
        measure: u32::try_from(unique_files.len()).expect("cycle size fits in u32"),
        unit: "files".to_string(),
        title: format!(
            "{} import each other",
            plural(unique_files.len(), "file", "files")
        ),
        at: format!("{}:{first_line}", ctx.vertices[first_global].1),
        notes,
        body,
    }
}

struct WitnessSearch {
    start: usize,
    start_state: usize,
    start_phys: usize,
    limit_len: usize,
    stamp: u32,
}

struct WitnessBfs {
    visited_gen: Vec<u32>,
    parent: Vec<usize>,
    queue: VecDeque<(usize, usize)>,
    generation: u32,
}

impl WitnessBfs {
    fn new(num_vertices: usize) -> Self {
        let states = num_vertices * 2;
        Self {
            visited_gen: vec![0; states],
            parent: vec![0; states],
            queue: VecDeque::new(),
            generation: 0,
        }
    }

    fn find_shorter_than(
        &mut self,
        start: usize,
        limit_len: usize,
        adj: &[Vec<usize>],
        phys_file: &[usize],
    ) -> Option<Vec<usize>> {
        if limit_len <= 2 {
            return None;
        }
        self.generation += 1;
        let search = WitnessSearch {
            start,
            start_state: start << 1,
            start_phys: phys_file[start],
            limit_len,
            stamp: self.generation,
        };
        self.queue.clear();
        self.visited_gen[search.start_state] = search.stamp;
        self.queue.push_back((search.start_state, 0));

        while let Some((state, depth)) = self.queue.pop_front() {
            if depth + 1 >= search.limit_len {
                break;
            }
            if let Some(cycle) = self.expand_state(&search, state, depth, adj, phys_file) {
                return Some(cycle);
            }
        }
        None
    }

    fn expand_state(
        &mut self,
        search: &WitnessSearch,
        state: usize,
        depth: usize,
        adj: &[Vec<usize>],
        phys_file: &[usize],
    ) -> Option<Vec<usize>> {
        let u = state >> 1;
        let crossed = (state & 1) != 0;
        let can_enqueue = depth + 2 < search.limit_len;

        for &w in &adj[u] {
            let next_crossed = crossed || phys_file[w] != search.start_phys;
            if w == search.start && next_crossed {
                return Some(self.reconstruct(search.start_state, state));
            }
            if w == search.start || !can_enqueue {
                continue;
            }
            let next_state = (w << 1) | usize::from(next_crossed);
            if self.visited_gen[next_state] == search.stamp {
                continue;
            }
            self.visited_gen[next_state] = search.stamp;
            self.parent[next_state] = state;
            self.queue.push_back((next_state, depth + 1));
        }
        None
    }

    fn reconstruct(&self, start_state: usize, end_state: usize) -> Vec<usize> {
        let mut path = vec![end_state >> 1];
        let mut cur = end_state;
        while cur != start_state {
            cur = self.parent[cur];
            path.push(cur >> 1);
        }
        path.reverse();
        path
    }
}

fn shortest_cross_file_loop(adj: &[Vec<usize>], phys_file: &[usize]) -> Vec<usize> {
    let n = adj.len();
    let mut bfs = WitnessBfs::new(n);
    let mut best: Option<Vec<usize>> = None;

    for start in 0..n.min(200) {
        let limit_len = best.as_ref().map_or(usize::MAX, Vec::len);
        let Some(path) = bfs.find_shorter_than(start, limit_len, adj, phys_file) else {
            continue;
        };
        best = Some(path);
        if best.as_ref().is_some_and(|b| b.len() == 2) {
            break;
        }
    }
    best.unwrap_or_else(|| (0..n).collect())
}

/// Iterative Kosaraju SCC over dense canonical integer vertex IDs `0..num_nodes`.
fn compute_sccs_indexed(num_nodes: usize, adj: &[Vec<usize>]) -> Vec<Vec<usize>> {
    let edge_count: usize = adj.iter().map(Vec::len).sum();
    let mut graph = DiGraph::<(), ()>::with_capacity(num_nodes, edge_count);
    for _ in 0..num_nodes {
        graph.add_node(());
    }
    for (u, targets) in adj.iter().enumerate() {
        let from_idx = NodeIndex::new(u);
        for &v in targets {
            graph.add_edge(from_idx, NodeIndex::new(v), ());
        }
    }

    let mut sccs: Vec<Vec<usize>> = kosaraju_scc(&graph)
        .into_iter()
        .filter(|comp| comp.len() > 1)
        .map(|comp| {
            let mut items: Vec<usize> = comp.into_iter().map(NodeIndex::index).collect();
            items.sort_unstable();
            items
        })
        .collect();
    sccs.sort_unstable();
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
        assert_eq!(findings[0].key, "[zig] scripts/a.zig <-> scripts/b.zig");
        assert_eq!(findings[0].measure, 2);
    }

    #[test]
    fn same_file_inline_module_bridge_preserves_rust_import_cycle() {
        let mut model = Model::new(PathBuf::from("/repo"));
        let fa = model.add_file("src/a.rs", Language::Rust, PackageId(0), 20);
        let fb = model.add_file("src/b.rs", Language::Rust, PackageId(0), 20);
        let na = model.add_scoped_node("lib", "crate::a", Language::Rust, Some(fa));
        let na_child = model.add_scoped_node("lib", "crate::a::child", Language::Rust, Some(fa));
        let nb = model.add_scoped_node("lib", "crate::b", Language::Rust, Some(fb));

        model.add_edge(ImportEdge {
            from_file: fa,
            to_file: fb,
            from_node: na,
            to_node: nb,
            kind: EdgeKind::Runtime,
            line: 2,
        });
        model.add_edge(ImportEdge {
            from_file: fb,
            to_file: fa,
            from_node: nb,
            to_node: na_child,
            kind: EdgeKind::Runtime,
            line: 4,
        });
        model.add_edge(ImportEdge {
            from_file: fa,
            to_file: fa,
            from_node: na_child,
            to_node: na,
            kind: EdgeKind::Runtime,
            line: 10,
        });
        // Decoy same-file reverse edge so `a <-> a::child` forms a shorter single-file loop.
        model.add_edge(ImportEdge {
            from_file: fa,
            to_file: fa,
            from_node: na,
            to_node: na_child,
            kind: EdgeKind::Runtime,
            line: 12,
        });

        assert!(run_module_cycles(&model).is_empty());
        let imports = run_import_cycles(&model);
        assert_eq!(imports.len(), 1);
        assert_eq!(
            imports[0].key,
            "[rust:lib] src/a.rs (crate::a) <-> src/a.rs (crate::a::child) <-> src/b.rs (crate::b)"
        );
        assert_eq!(imports[0].measure, 2);
        assert!(
            imports[0]
                .notes
                .iter()
                .any(|n| n == "src/a.rs imports src/b.rs"),
            "notes must witness the cross-file loop: {:?}",
            imports[0].notes
        );
    }

    #[test]
    fn same_file_module_cycle_does_not_hide_separate_cross_file_import_cycle() {
        let mut model = Model::new(PathBuf::from("/repo"));
        let fa = model.add_file("src/a.rs", Language::Rust, PackageId(0), 30);
        let fb = model.add_file("src/b.rs", Language::Rust, PackageId(0), 20);
        let fsub = model.add_file("src/a/sub.rs", Language::Rust, PackageId(0), 20);

        let na = model.add_scoped_node("lib", "crate::a", Language::Rust, Some(fa));
        let nb = model.add_scoped_node("lib", "crate::b", Language::Rust, Some(fb));
        let nsub = model.add_scoped_node("lib", "crate::a::sub", Language::Rust, Some(fsub));
        let nx = model.add_scoped_node("lib", "crate::a::x", Language::Rust, Some(fa));
        let ny = model.add_scoped_node("lib", "crate::a::y", Language::Rust, Some(fa));

        // Cross-file import cycle: a -> b -> a::sub -> a
        for (ff, tf, fn_, tn, line) in [
            (fa, fb, na, nb, 1),
            (fb, fsub, nb, nsub, 2),
            (fsub, fa, nsub, na, 3),
            // Same-file links connecting an unrelated module cycle x <-> y to a.
            (fa, fa, na, nx, 4),
            (fa, fa, nx, na, 5),
            (fa, fa, nx, ny, 6),
            (fa, fa, ny, nx, 7),
        ] {
            model.add_edge(ImportEdge {
                from_file: ff,
                to_file: tf,
                from_node: fn_,
                to_node: tn,
                kind: EdgeKind::Runtime,
                line,
            });
        }

        let mods = run_module_cycles(&model);
        assert_eq!(mods.len(), 1);
        assert_eq!(mods[0].key, "[rust:lib] crate::a::x <-> crate::a::y");

        let imports = run_import_cycles(&model);
        assert_eq!(imports.len(), 1, "cross-file cycle must not be hidden");
        assert_eq!(imports[0].measure, 3);
        assert!(
            imports[0]
                .notes
                .iter()
                .any(|n| n == "src/a.rs imports src/b.rs"),
            "notes must witness the cross-file loop: {:?}",
            imports[0].notes
        );
    }

    #[test]
    fn distinct_import_sccs_over_same_files_in_one_target_emit_separate_findings() {
        let mut model = Model::new(PathBuf::from("/repo"));
        let fa = model.add_file("src/a.rs", Language::Rust, PackageId(0), 20);
        let fb = model.add_file("src/b.rs", Language::Rust, PackageId(0), 20);
        let fc = model.add_file("src/c.rs", Language::Rust, PackageId(0), 20);

        // Two independent nested-bridge SCCs across the same three physical files in `lib`:
        // SCC 1: root::a -> root::a::b -> root::a::b::c -> root::a
        // SCC 2: other::a -> other::a::c -> other::a::c::b -> other::a
        let m1 = model.add_scoped_node("lib", "crate::m", Language::Rust, Some(fa));
        let m2 = model.add_scoped_node("lib", "crate::m::b", Language::Rust, Some(fb));
        let m3 = model.add_scoped_node("lib", "crate::m::b::c", Language::Rust, Some(fc));
        let n1 = model.add_scoped_node("lib", "crate::n", Language::Rust, Some(fa));
        let n2 = model.add_scoped_node("lib", "crate::n::c", Language::Rust, Some(fc));
        let n3 = model.add_scoped_node("lib", "crate::n::c::b", Language::Rust, Some(fb));

        for (ff, tf, fn_, tn, line) in [
            (fa, fb, m1, m2, 1),
            (fb, fc, m2, m3, 2),
            (fc, fa, m3, m1, 3),
            (fa, fc, n1, n2, 10),
            (fc, fb, n2, n3, 11),
            (fb, fa, n3, n1, 12),
        ] {
            model.add_edge(ImportEdge {
                from_file: ff,
                to_file: tf,
                from_node: fn_,
                to_node: tn,
                kind: EdgeKind::Runtime,
                line,
            });
        }

        let mut imports = run_import_cycles(&model);
        imports.sort_by(|a, b| a.key.cmp(&b.key));
        assert_eq!(
            imports.len(),
            2,
            "distinct SCCs must not collapse into one finding"
        );
        assert_ne!(imports[0].key, imports[1].key);
        assert_eq!(imports[0].measure, 3);
        assert_eq!(imports[1].measure, 3);
    }

    #[test]
    fn ts_and_zig_module_cycles_on_same_paths_emit_distinct_keys() {
        let mut model = Model::new(PathBuf::from("/repo"));
        let ta = model.add_file("src/a/x.ts", Language::Ts, PackageId(0), 10);
        let tb = model.add_file("src/b/y.ts", Language::Ts, PackageId(0), 10);
        let nta = model.add_node("src/a", Language::Ts, None);
        let ntb = model.add_node("src/b", Language::Ts, None);
        model.add_edge(ImportEdge {
            from_file: ta,
            to_file: tb,
            from_node: nta,
            to_node: ntb,
            kind: EdgeKind::Runtime,
            line: 1,
        });
        model.add_edge(ImportEdge {
            from_file: tb,
            to_file: ta,
            from_node: ntb,
            to_node: nta,
            kind: EdgeKind::Runtime,
            line: 2,
        });

        let za = model.add_file("src/a/x.zig", Language::Zig, PackageId(1), 10);
        let zb = model.add_file("src/b/y.zig", Language::Zig, PackageId(1), 10);
        let nza = model.add_node("src/a", Language::Zig, None);
        let nzb = model.add_node("src/b", Language::Zig, None);
        model.add_edge(ImportEdge {
            from_file: za,
            to_file: zb,
            from_node: nza,
            to_node: nzb,
            kind: EdgeKind::Runtime,
            line: 1,
        });
        model.add_edge(ImportEdge {
            from_file: zb,
            to_file: za,
            from_node: nzb,
            to_node: nza,
            kind: EdgeKind::Runtime,
            line: 2,
        });

        let outcome = crate::engine::evaluate(&model, &crate::config::Config::default(), &[], &[]);
        let mut keys: Vec<String> = outcome
            .report
            .findings
            .into_iter()
            .filter(|f| f.rule == "module-cycle")
            .map(|f| f.key)
            .collect();
        keys.sort();
        assert_eq!(keys, vec!["[zig] src/a <-> src/b", "src/a <-> src/b"]);
    }

    #[test]
    fn literal_bracket_ts_paths_never_collide_with_scoped_language_keys() {
        let mut model = Model::new(PathBuf::from("/repo"));
        let ta = model.add_file("[zig] src/a/x.ts", Language::Ts, PackageId(0), 10);
        let tb = model.add_file("src/b/y.ts", Language::Ts, PackageId(0), 10);
        let nta = model.add_node("[zig] src/a", Language::Ts, None);
        let ntb = model.add_node("src/b", Language::Ts, None);
        model.add_edge(ImportEdge {
            from_file: ta,
            to_file: tb,
            from_node: nta,
            to_node: ntb,
            kind: EdgeKind::Runtime,
            line: 1,
        });
        model.add_edge(ImportEdge {
            from_file: tb,
            to_file: ta,
            from_node: ntb,
            to_node: nta,
            kind: EdgeKind::Runtime,
            line: 2,
        });

        let za = model.add_file("src/a/x.zig", Language::Zig, PackageId(1), 10);
        let zb = model.add_file("src/b/y.zig", Language::Zig, PackageId(1), 10);
        let nza = model.add_node("src/a", Language::Zig, None);
        let nzb = model.add_node("src/b", Language::Zig, None);
        model.add_edge(ImportEdge {
            from_file: za,
            to_file: zb,
            from_node: nza,
            to_node: nzb,
            kind: EdgeKind::Runtime,
            line: 1,
        });
        model.add_edge(ImportEdge {
            from_file: zb,
            to_file: za,
            from_node: nzb,
            to_node: nza,
            kind: EdgeKind::Runtime,
            line: 2,
        });

        let outcome = crate::engine::evaluate(&model, &crate::config::Config::default(), &[], &[]);
        let mut keys: Vec<String> = outcome
            .report
            .findings
            .into_iter()
            .filter(|f| f.rule == "module-cycle")
            .map(|f| f.key)
            .collect();
        keys.sort();
        assert_eq!(
            keys,
            vec!["[ts] [zig] src/a <-> src/b", "[zig] src/a <-> src/b"]
        );
    }

    #[test]
    fn separator_and_paren_characters_in_file_names_never_collide_across_sccs() {
        let mut model = Model::new(PathBuf::from("/repo"));
        let f1a = model.add_file("dir/a.zig", Language::Zig, PackageId(0), 10);
        let f1b = model.add_file("dir/b.zig <-> dir/c.zig", Language::Zig, PackageId(0), 10);
        let f2a = model.add_file("dir/a.zig <-> dir/b.zig", Language::Zig, PackageId(0), 10);
        let f2b = model.add_file("dir/c.zig", Language::Zig, PackageId(0), 10);
        let ndir = model.add_node("dir", Language::Zig, None);

        for (from, to, line) in [(f1a, f1b, 1), (f1b, f1a, 2), (f2a, f2b, 3), (f2b, f2a, 4)] {
            model.add_edge(ImportEdge {
                from_file: from,
                to_file: to,
                from_node: ndir,
                to_node: ndir,
                kind: EdgeKind::Runtime,
                line,
            });
        }

        // Also check Rust scoped path/module pair escaping against adversarial file names.
        let r1 = model.add_file("src/a.rs (crate::m)", Language::Rust, PackageId(1), 10);
        let r2 = model.add_file("src/b.rs", Language::Rust, PackageId(1), 10);
        let nr1 = model.add_scoped_node("lib", "crate::a", Language::Rust, Some(r1));
        let nr2 = model.add_scoped_node("lib", "crate::a::b", Language::Rust, Some(r2));
        model.add_edge(ImportEdge {
            from_file: r1,
            to_file: r2,
            from_node: nr1,
            to_node: nr2,
            kind: EdgeKind::Runtime,
            line: 1,
        });
        model.add_edge(ImportEdge {
            from_file: r2,
            to_file: r1,
            from_node: nr2,
            to_node: nr1,
            kind: EdgeKind::Runtime,
            line: 2,
        });

        let outcome = crate::engine::evaluate(&model, &crate::config::Config::default(), &[], &[]);
        let zig_imports: Vec<_> = outcome
            .report
            .findings
            .iter()
            .filter(|f| f.rule == "import-cycle" && f.language == Language::Zig)
            .collect();
        assert_eq!(zig_imports.len(), 2);
        assert_ne!(zig_imports[0].key, zig_imports[1].key);
        assert_eq!(zig_imports[0].measure, 2);
        assert_eq!(zig_imports[1].measure, 2);

        let rust_imports: Vec<_> = outcome
            .report
            .findings
            .iter()
            .filter(|f| f.rule == "import-cycle" && f.language == Language::Rust)
            .collect();
        assert_eq!(rust_imports.len(), 1);
        assert!(rust_imports[0].key.contains("%28crate::m%29"));
        assert_eq!(rust_imports[0].measure, 2);
    }

    #[test]
    fn single_file_inline_module_cycle_is_suppressed_for_import_cycle() {
        let mut model = Model::new(PathBuf::from("/repo"));
        let fa = model.add_file("src/a.rs", Language::Rust, PackageId(0), 20);
        let nx = model.add_scoped_node("lib", "crate::a::x", Language::Rust, Some(fa));
        let ny = model.add_scoped_node("lib", "crate::a::y", Language::Rust, Some(fa));

        model.add_edge(ImportEdge {
            from_file: fa,
            to_file: fa,
            from_node: nx,
            to_node: ny,
            kind: EdgeKind::Runtime,
            line: 3,
        });
        model.add_edge(ImportEdge {
            from_file: fa,
            to_file: fa,
            from_node: ny,
            to_node: nx,
            kind: EdgeKind::Runtime,
            line: 8,
        });

        assert!(run_import_cycles(&model).is_empty());
    }

    #[test]
    fn distinct_rust_targets_emit_unambiguous_cycle_keys() {
        let mut model = Model::new(PathBuf::from("/repo"));
        let fa = model.add_file("src/a.rs", Language::Rust, PackageId(0), 15);
        let fb = model.add_file("src/b.rs", Language::Rust, PackageId(0), 15);
        let fsub = model.add_file("src/a/sub.rs", Language::Rust, PackageId(0), 15);

        for target in ["lib", "bin:tool"] {
            let na = model.add_scoped_node(target, "crate::a", Language::Rust, Some(fa));
            let nb = model.add_scoped_node(target, "crate::b", Language::Rust, Some(fb));
            let nsub = model.add_scoped_node(target, "crate::a::sub", Language::Rust, Some(fsub));

            model.add_edge(ImportEdge {
                from_file: fa,
                to_file: fb,
                from_node: na,
                to_node: nb,
                kind: EdgeKind::Runtime,
                line: 1,
            });
            model.add_edge(ImportEdge {
                from_file: fb,
                to_file: fa,
                from_node: nb,
                to_node: na,
                kind: EdgeKind::Runtime,
                line: 2,
            });
            model.add_edge(ImportEdge {
                from_file: fa,
                to_file: fsub,
                from_node: na,
                to_node: nsub,
                kind: EdgeKind::Runtime,
                line: 3,
            });
            model.add_edge(ImportEdge {
                from_file: fsub,
                to_file: fa,
                from_node: nsub,
                to_node: na,
                kind: EdgeKind::Runtime,
                line: 4,
            });
        }

        let mut mod_keys: Vec<String> = run_module_cycles(&model)
            .into_iter()
            .map(|f| f.key)
            .collect();
        mod_keys.sort();
        assert_eq!(
            mod_keys,
            vec![
                "[rust:bin:tool] crate::a <-> crate::b",
                "[rust:lib] crate::a <-> crate::b",
            ]
        );

        let mut imp_keys: Vec<String> = run_import_cycles(&model)
            .into_iter()
            .map(|f| f.key)
            .collect();
        imp_keys.sort();
        assert_eq!(
            imp_keys,
            vec![
                "[rust:bin:tool] src/a.rs (crate::a) <-> src/a/sub.rs (crate::a::sub)",
                "[rust:lib] src/a.rs (crate::a) <-> src/a/sub.rs (crate::a::sub)",
            ]
        );
    }

    fn naive_pick_layer_node(alive: &[bool], out_deg: &[i64], in_deg: &[i64]) -> (usize, bool) {
        let mut pick_source = None;
        let mut pick_lightest = None;
        for u in 0..alive.len() {
            if !alive[u] {
                continue;
            }
            if out_deg[u] == 0 {
                return (u, false);
            }
            if pick_source.is_none() && in_deg[u] == 0 {
                pick_source = Some(u);
            }
            let diff = out_deg[u] - in_deg[u];
            if pick_lightest.is_none_or(|b| diff < out_deg[b] - in_deg[b]) {
                pick_lightest = Some(u);
            }
        }
        if let Some(src) = pick_source {
            return (src, true);
        }
        (pick_lightest.unwrap(), false)
    }

    fn naive_decrement_neighbors(
        pick: usize,
        links: &[ModuleLink],
        alive: &[bool],
        out_deg: &mut [i64],
        in_deg: &mut [i64],
    ) {
        for &(a, b, ref edges) in links {
            let w = i64::try_from(edges.len()).unwrap();
            if a == pick && alive[b] {
                in_deg[b] -= w;
            }
            if b == pick && alive[a] {
                out_deg[a] -= w;
            }
        }
    }

    fn naive_greedy_layering(n: usize, links: &[ModuleLink]) -> Vec<usize> {
        let mut out_deg = vec![0i64; n];
        let mut in_deg = vec![0i64; n];
        for &(a, b, ref edges) in links {
            let w = i64::try_from(edges.len()).unwrap();
            out_deg[a] += w;
            in_deg[b] += w;
        }
        let mut alive = vec![true; n];
        let mut low = Vec::new();
        let mut high = Vec::new();
        for _ in 0..n {
            let (pick, is_high) = naive_pick_layer_node(&alive, &out_deg, &in_deg);
            if is_high {
                high.insert(0, pick);
            } else {
                low.push(pick);
            }
            alive[pick] = false;
            naive_decrement_neighbors(pick, links, &alive, &mut out_deg, &mut in_deg);
        }
        low.extend(high);
        low
    }

    fn push_random_module_links_from(
        a: usize,
        n: usize,
        next_u64: &mut impl FnMut() -> u64,
        links: &mut Vec<ModuleLink>,
    ) {
        for b in 0..n {
            if a == b || (next_u64() % 10) >= 4 {
                continue;
            }
            let weight = 1 + usize::try_from(next_u64() % 4).unwrap();
            let dummy: Vec<CrossEdge> = (0..weight)
                .map(|i| CrossEdge {
                    from_file: format!("a{a}.ts"),
                    to_file: format!("b{b}_{i}.ts"),
                    line: 1,
                })
                .collect();
            links.push((a, b, dummy));
        }
    }

    fn make_random_module_links(n: usize, next_u64: &mut impl FnMut() -> u64) -> Vec<ModuleLink> {
        let mut links: Vec<ModuleLink> = Vec::new();
        for a in 0..n {
            push_random_module_links_from(a, n, next_u64, &mut links);
        }
        links
    }

    #[test]
    fn greedy_layering_matches_naive_reference_on_weighted_and_tied_graphs() {
        let mut seed: u64 = 0x5EED_CAFE_1234_5678;
        let mut next_u64 = || {
            seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1);
            seed
        };

        for case in 0..40 {
            let n = 3 + (case % 18);
            let links = make_random_module_links(n, &mut next_u64);
            let expected = naive_greedy_layering(n, &links);
            let actual = greedy_layering(n, &links);
            assert_eq!(actual, expected, "mismatch on random graph case {case}");
        }
    }

    fn reconstruct_unbounded_cycle(
        start: usize,
        end: (usize, bool),
        prev: &FxHashMap<(usize, bool), (usize, bool)>,
    ) -> Vec<usize> {
        let mut path = vec![end.0];
        let mut cur = end;
        while cur != (start, false) {
            cur = prev[&cur];
            path.push(cur.0);
        }
        path.reverse();
        path
    }

    fn expand_unbounded_neighbors(
        start: usize,
        cur: (usize, bool),
        adj: &[Vec<usize>],
        phys: &[usize],
        prev: &mut FxHashMap<(usize, bool), (usize, bool)>,
        q: &mut VecDeque<(usize, bool)>,
    ) -> Option<Vec<usize>> {
        let (u, crossed) = cur;
        for &w in &adj[u] {
            let next_crossed = crossed || phys[w] != phys[start];
            if w == start && next_crossed {
                return Some(reconstruct_unbounded_cycle(start, cur, prev));
            }
            if w == start {
                continue;
            }
            if let std::collections::hash_map::Entry::Vacant(slot) = prev.entry((w, next_crossed)) {
                slot.insert(cur);
                q.push_back((w, next_crossed));
            }
        }
        None
    }

    fn unbounded_bfs_from(start: usize, adj: &[Vec<usize>], phys: &[usize]) -> Option<Vec<usize>> {
        let mut prev: FxHashMap<(usize, bool), (usize, bool)> = FxHashMap::default();
        let mut q = VecDeque::new();
        q.push_back((start, false));
        while let Some(cur) = q.pop_front() {
            if let Some(cycle) =
                expand_unbounded_neighbors(start, cur, adj, phys, &mut prev, &mut q)
            {
                return Some(cycle);
            }
        }
        None
    }

    fn unbounded_shortest_cross_file_loop(adj: &[Vec<usize>], phys: &[usize]) -> Vec<usize> {
        let n = adj.len();
        let mut best: Option<Vec<usize>> = None;
        for start in 0..n.min(200) {
            let Some(path) = unbounded_bfs_from(start, adj, phys) else {
                continue;
            };
            if best.as_ref().is_none_or(|b| path.len() < b.len()) {
                best = Some(path);
            }
            if best.as_ref().is_some_and(|b| b.len() == 2) {
                break;
            }
        }
        best.unwrap_or_else(|| (0..n).collect())
    }

    fn push_random_scc_neighbors(
        u: usize,
        n: usize,
        next_u64: &mut impl FnMut() -> u64,
        slot: &mut Vec<usize>,
    ) {
        for v in 0..n {
            if u != v && (next_u64() % 10) < 3 {
                slot.push(v);
            }
        }
    }

    fn make_random_scc_adj(n: usize, next_u64: &mut impl FnMut() -> u64) -> Vec<Vec<usize>> {
        let mut adj: Vec<Vec<usize>> = vec![Vec::new(); n];
        for (i, slot) in adj.iter_mut().enumerate() {
            slot.push((i + 1) % n);
        }
        for (u, slot) in adj.iter_mut().enumerate() {
            push_random_scc_neighbors(u, n, next_u64, slot);
        }
        dedup_adj(&mut adj);
        adj
    }

    #[test]
    fn bounded_witness_bfs_matches_unbounded_reference_with_decoys_and_chords() {
        let mut seed: u64 = 0xDEAD_BEEF_9988_7766;
        let mut next_u64 = || {
            seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1);
            seed
        };

        for case in 0..30 {
            let n = 4 + (case % 16);
            let num_files = 2 + (case % 5);
            let phys: Vec<usize> = (0..n).map(|i| i % num_files).collect();
            let adj = make_random_scc_adj(n, &mut next_u64);
            let expected = unbounded_shortest_cross_file_loop(&adj, &phys);
            let actual = shortest_cross_file_loop(&adj, &phys);
            assert_eq!(actual, expected, "witness mismatch on case {case}");
        }
    }

    #[test]
    fn cycle_rules_emit_byte_identical_json_across_shuffled_insertion_orders() {
        let build = |reverse: bool| {
            let mut model = Model::new(PathBuf::from("/repo"));
            let mut file_specs = vec![
                ("src/a/one.ts", Language::Ts),
                ("src/b/two.ts", Language::Ts),
                ("src/c/three.ts", Language::Ts),
                ("crates/app/src/x.rs", Language::Rust),
                ("crates/app/src/y.rs", Language::Rust),
                ("crates/app/src/x/sub.rs", Language::Rust),
                ("scripts/p.zig", Language::Zig),
                ("scripts/q.zig", Language::Zig),
                ("scripts/r.zig", Language::Zig),
            ];
            if reverse {
                file_specs.reverse();
            }
            let mut fids = FxHashMap::default();
            for (path, lang) in file_specs {
                fids.insert(path, model.add_file(path, lang, PackageId(0), 20));
            }
            let mut node_specs = vec![
                ("", "src/a", Language::Ts, None),
                ("", "src/b", Language::Ts, None),
                ("", "src/c", Language::Ts, None),
                (
                    "lib",
                    "crate::x",
                    Language::Rust,
                    Some(fids["crates/app/src/x.rs"]),
                ),
                (
                    "lib",
                    "crate::y",
                    Language::Rust,
                    Some(fids["crates/app/src/y.rs"]),
                ),
                (
                    "lib",
                    "crate::x::sub",
                    Language::Rust,
                    Some(fids["crates/app/src/x/sub.rs"]),
                ),
                ("", "scripts", Language::Zig, None),
            ];
            if reverse {
                node_specs.reverse();
            }
            let mut nids = FxHashMap::default();
            for (target, key, lang, file) in node_specs {
                nids.insert(
                    (target, key),
                    model.add_scoped_node(target, key, lang, file),
                );
            }
            let mut edge_specs = vec![
                (
                    "src/a/one.ts",
                    "src/b/two.ts",
                    ("", "src/a"),
                    ("", "src/b"),
                    3,
                ),
                (
                    "src/b/two.ts",
                    "src/c/three.ts",
                    ("", "src/b"),
                    ("", "src/c"),
                    5,
                ),
                (
                    "src/c/three.ts",
                    "src/a/one.ts",
                    ("", "src/c"),
                    ("", "src/a"),
                    2,
                ),
                (
                    "crates/app/src/x.rs",
                    "crates/app/src/y.rs",
                    ("lib", "crate::x"),
                    ("lib", "crate::y"),
                    1,
                ),
                (
                    "crates/app/src/y.rs",
                    "crates/app/src/x.rs",
                    ("lib", "crate::y"),
                    ("lib", "crate::x"),
                    2,
                ),
                (
                    "crates/app/src/x.rs",
                    "crates/app/src/x/sub.rs",
                    ("lib", "crate::x"),
                    ("lib", "crate::x::sub"),
                    4,
                ),
                (
                    "crates/app/src/x/sub.rs",
                    "crates/app/src/x.rs",
                    ("lib", "crate::x::sub"),
                    ("lib", "crate::x"),
                    7,
                ),
                (
                    "scripts/p.zig",
                    "scripts/q.zig",
                    ("", "scripts"),
                    ("", "scripts"),
                    1,
                ),
                (
                    "scripts/q.zig",
                    "scripts/r.zig",
                    ("", "scripts"),
                    ("", "scripts"),
                    2,
                ),
                (
                    "scripts/r.zig",
                    "scripts/p.zig",
                    ("", "scripts"),
                    ("", "scripts"),
                    3,
                ),
            ];
            if reverse {
                edge_specs.reverse();
            }
            for (ff, tf, fn_k, tn_k, line) in edge_specs {
                model.add_edge(ImportEdge {
                    from_file: fids[ff],
                    to_file: fids[tf],
                    from_node: nids[&fn_k],
                    to_node: nids[&tn_k],
                    kind: EdgeKind::Runtime,
                    line,
                });
            }
            crate::report::render_json(
                &crate::engine::evaluate(&model, &crate::config::Config::default(), &[], &[])
                    .report,
            )
        };

        assert_eq!(build(false), build(true));
    }
}
