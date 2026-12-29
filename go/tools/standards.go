package tools

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"unicode/utf8"
)

// StandardsFile is the one shared config, read from the Git top-level.
const StandardsFile = "standards.json"

// Tool sections of standards.json. The npm CLI owns every section but structure; this package
// validates their shape so both wrappers accept and reject the same files.
const (
	sectionOxlint      = "oxlint"
	sectionOxfmt       = "oxfmt"
	sectionKnip        = "knip"
	sectionDupes       = "dupes"
	sectionCodequality = "codequality"
	sectionStructure   = "structure"
)

var sections = []string{sectionOxlint, sectionOxfmt, sectionKnip, sectionDupes, sectionCodequality, sectionStructure}

// excluding lists the sections that read "exclude"; knip's scope is its own entry and project.
var excluding = []string{sectionOxlint, sectionOxfmt, sectionDupes, sectionCodequality, sectionStructure}

var objectKeys = append([]string{"release"}, sections...)
var topLevel = append([]string{"$schema", "minVersion", "exclude"}, objectKeys...)

var excludeEntryKeys = []string{"paths", "tools"}

// defaultExclude is excluded from every tool; "exclude" appends to it.
var defaultExclude = []string{"**/node_modules/**", "**/.git/**"}

// portableSegment is one path segment of the portable subset: a literal, `**`, or `*` wildcards
// inside one segment.
var portableSegment = regexp.MustCompile(`^(?:\*\*|[^*?[\]{}!\\]*(?:\*[^*?[\]{}!\\]+)*\*?)$`)

// strictSemver is SemVer 2.0.0 without a leading "v".
var strictSemver = regexp.MustCompile(`^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$`)

const structureConfigLabel = `standards.json "structure"`

// structureOwned maps keys the structure gate owns to the reason shown when a file sets them.
var structureOwned = map[string]string{
	"ignore": `list ignored paths in the top-level "exclude"`,
}

type excludeEntry struct {
	glob string
	// tools is nil for an entry that applies to every tool.
	tools []string
}

// Standards is a validated standards.json.
type Standards struct {
	// Root is the Git top-level holding standards.json; every path in the file is relative to it.
	Root     string
	Path     string
	data     map[string]any
	excludes []excludeEntry
}

// LoadStandards reads standards.json from the Git top-level of cwd. It fails closed outside a work
// tree, when the file is missing or invalid, or when a config file it replaces is still present.
func LoadStandards(ctx context.Context, cwd string) (Standards, error) {
	root, err := gitTopLevel(ctx, cwd)
	if err != nil {
		return Standards{}, err
	}
	file := filepath.Join(root, StandardsFile)
	raw, err := os.ReadFile(file) // #nosec G304 -- standards.json at the repository's Git top-level.
	if errors.Is(err, os.ErrNotExist) {
		return Standards{}, fmt.Errorf("missing %s in %s. It holds the project's shared config; create it with {}", StandardsFile, root)
	}
	if err != nil {
		return Standards{}, fmt.Errorf("cannot read %s: %w", file, err)
	}
	standards, err := ParseStandards(file, raw)
	if err != nil {
		return Standards{}, err
	}
	if err := rejectSuperseded(ctx, root, standards.ExcludedFor("")); err != nil {
		return Standards{}, err
	}
	return standards, nil
}

// ParseStandards validates standards.json text (JSON with comments) whose directory is the root.
func ParseStandards(file string, raw []byte) (Standards, error) {
	value, standard, err := decodeJSONC(raw)
	if errors.Is(err, errLoneSurrogate) {
		return Standards{}, fmt.Errorf("%s has a string with a lone surrogate", file)
	}
	if err != nil {
		return Standards{}, fmt.Errorf("cannot parse %s: %w", file, err)
	}
	data, ok := value.(map[string]any)
	if !ok {
		return Standards{}, fmt.Errorf("%s must contain a JSON object", file)
	}
	if err := checkKeys(standard); err != nil {
		return Standards{}, fmt.Errorf("%s %w", file, err)
	}
	for _, key := range sortedKeys(data) {
		if !slices.Contains(topLevel, key) {
			return Standards{}, fmt.Errorf(`%s sets unknown key "%s". Allowed: %s`, file, key, strings.Join(topLevel, ", "))
		}
	}
	if err := checkMinVersion(data, file); err != nil {
		return Standards{}, err
	}
	for _, name := range objectKeys {
		if _, ok := data[name]; !ok {
			continue
		}
		if _, ok := data[name].(map[string]any); !ok {
			return Standards{}, fmt.Errorf(`%s: "%s" must be an object`, file, name)
		}
	}
	excludes, err := parseExclude(data, file)
	if err != nil {
		return Standards{}, err
	}
	return Standards{Root: filepath.Dir(file), Path: file, data: data, excludes: excludes}, nil
}

// ExcludedFor returns the root-relative globs excluded for tool, or for every tool when tool is "".
func (s Standards) ExcludedFor(tool string) []string {
	globs := make([]string, 0, len(s.excludes))
	for _, entry := range s.excludes {
		if entry.tools == nil || (tool != "" && slices.Contains(entry.tools, tool)) {
			globs = append(globs, entry.glob)
		}
	}
	return globs
}

// StructureConfig renders structure-lint's managed config from the structure section: "projects"
// and the exclude list as "ignore", both relative to the root. structure-lint reads it with
// --config-root, so the globs match repository paths whichever directory is scanned. "projects"
// lists projects of every language; structure-lint keeps the ones under the scanned directory that
// the requested language owns, and fails when none remain. A set "booleanChain" adds the
// [rules.long-boolean-chain] table last, after every top-level key.
func StructureConfig(s Standards, ignored []string) (string, error) {
	data, _ := s.data[sectionStructure].(map[string]any)
	keys := sortedKeys(data)
	for _, key := range keys {
		if reason, owned := structureOwned[key]; owned {
			return "", fmt.Errorf(`%s: "structure.%s" is not allowed: %s`, s.Path, key, reason)
		}
	}
	for _, key := range keys {
		if key != "projects" && key != "booleanChain" && key != "componentFiles" {
			return "", fmt.Errorf(`%s sets "%s": only "projects", "booleanChain" and "componentFiles" are allowed`, structureConfigLabel, key)
		}
	}
	globs := s.ExcludedFor(sectionStructure)
	for _, path := range ignored {
		globs = append(globs, ignoredGlob(path))
	}
	scope := "ignore = " + tomlList(globs) + "\n"
	if raw, ok := data["projects"]; ok {
		projects, valid := nonBlankStrings(raw)
		if !valid {
			return "", fmt.Errorf(`%s sets "projects" to something other than a non-empty list of paths`, structureConfigLabel)
		}
		scope = "projects = " + tomlList(projects) + "\n" + scope
	}
	if raw, ok := data["componentFiles"]; ok {
		enabled, valid := raw.(bool)
		if !valid {
			return "", fmt.Errorf(`%s sets "componentFiles" to something other than a boolean`, structureConfigLabel)
		}
		if enabled {
			scope += "[rules]\ncomponent-files = true\n"
		}
	}
	rule, err := booleanChainRule(data)
	if err != nil {
		return "", err
	}
	return scope + rule, nil
}

// Bounds of structure.booleanChain.maxOperands. A repository may only lower the limit below
// structure-lint's default.
const (
	booleanChainMinOperands = 2
	booleanChainMaxOperands = 10
)

// booleanChainRule renders the long-boolean-chain options table for structure.booleanChain, or
// nothing when it is unset and structure-lint's default applies.
func booleanChainRule(data map[string]any) (string, error) {
	raw, ok := data["booleanChain"]
	if !ok {
		return "", nil
	}
	limit, valid := booleanChainMax(raw)
	if !valid {
		return "", fmt.Errorf(`%s sets "booleanChain" to something other than { "maxOperands": <integer from %d to %d> }`, structureConfigLabel, booleanChainMinOperands, booleanChainMaxOperands)
	}
	return fmt.Sprintf("[rules.long-boolean-chain]\nmax = %d\n", limit), nil
}

func booleanChainMax(raw any) (int, bool) {
	obj, ok := raw.(map[string]any)
	if !ok || len(obj) != 1 {
		return 0, false
	}
	number, ok := obj["maxOperands"].(json.Number)
	if !ok {
		return 0, false
	}
	value, err := number.Float64()
	if err != nil || value != math.Trunc(value) {
		return 0, false
	}
	if value < booleanChainMinOperands || value > booleanChainMaxOperands {
		return 0, false
	}
	return int(value), true
}

// globSpecial matches the characters a structure-lint glob reads as syntax.
var globSpecial = regexp.MustCompile(`[*?[\]{}!\\]`)

// ignoredGlob turns a path Git ignores into a structure-lint glob: glob characters escaped. A
// directory (listed with a trailing "/") names the directory itself, which covers everything below
// it and keeps discovery out of it.
func ignoredGlob(path string) string {
	return strings.TrimSuffix(globSpecial.ReplaceAllString(path, `\$0`), "/")
}

// ListIgnored returns the untracked paths under scope (relative to root) that Git ignores, relative
// to root. A wholly ignored directory is one entry ending in "/". structure-lint applies only the
// .gitignore files under the scanned directory, so the wrapper passes Git's own answer.
func ListIgnored(ctx context.Context, root, scope string) ([]string, error) {
	cmd := exec.CommandContext(ctx, "git", "--literal-pathspecs", "ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory", "--", scope) // #nosec G204 -- Fixed git subcommand; scope is a pathspec after "--".
	cmd.Dir = root
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	out, err := cmd.Output()
	if err != nil {
		return nil, fmt.Errorf("cannot list ignored files with git in %s: %s", root, strings.TrimSpace(stderr.String()))
	}
	var paths []string
	for _, path := range strings.Split(string(out), "\x00") {
		if path == "" {
			continue
		}
		// A name that isn't UTF-8 can't be matched exactly, so it fails.
		if !utf8.ValidString(path) {
			return nil, fmt.Errorf("git ignores a path that isn't valid UTF-8 (%q); rename it or delete it", path)
		}
		paths = append(paths, path)
	}
	return paths, nil
}

func sortedKeys(obj map[string]any) []string {
	keys := make([]string, 0, len(obj))
	for key := range obj {
		keys = append(keys, key)
	}
	slices.Sort(keys)
	return keys
}

// decodeJSONC decodes JSONC text, returning the value and the plain JSON it was read from.
func decodeJSONC(raw []byte) (any, []byte, error) {
	standard, err := standardizeJSONC(raw)
	if err != nil {
		return nil, nil, err
	}
	dec := json.NewDecoder(bytes.NewReader(standard))
	dec.UseNumber()
	var value any
	if err := dec.Decode(&value); err != nil {
		return nil, nil, err
	}
	if _, err := dec.Token(); !errors.Is(err, io.EOF) {
		return nil, nil, errors.New("unexpected text after the top-level value")
	}
	return value, standard, nil
}

// checkMinVersion checks minVersion's syntax only. It names the oldest @shaulavo/standards npm
// release the file works with, which the npm CLI compares; this module has no npm version.
func checkMinVersion(data map[string]any, file string) error {
	raw, ok := data["minVersion"]
	if !ok {
		return nil
	}
	version, isString := raw.(string)
	if !isString {
		return fmt.Errorf(`%s must set "minVersion" to a semver string such as "0.1.1"`, file)
	}
	if !validSemver(version) {
		return fmt.Errorf(`%s has invalid minVersion "%s". Use a semver string such as "0.1.1"`, file, version)
	}
	return nil
}

// Limits the npm CLI's semver parser enforces: a whole version of at most 256 characters, and
// major, minor and patch numbers no larger than JavaScript's largest safe integer.
const maxSemverLength = 256

func validSemver(version string) bool {
	match := strictSemver.FindStringSubmatch(version)
	if match == nil || len(version) > maxSemverLength {
		return false
	}
	for _, part := range match[1:4] {
		n, err := strconv.ParseInt(part, 10, 64)
		if err != nil || n > maxSafeJSONInt {
			return false
		}
	}
	return true
}

func parseExclude(data map[string]any, file string) ([]excludeEntry, error) {
	entries := make([]excludeEntry, 0, len(defaultExclude))
	for _, glob := range defaultExclude {
		entries = append(entries, excludeEntry{glob: glob})
	}
	value, present := data["exclude"]
	if !present {
		return entries, nil
	}
	list, ok := value.([]any)
	if !ok {
		return nil, fmt.Errorf(`%s: "exclude" must be a list`, file)
	}
	for _, item := range list {
		parsed, err := parseExcludeItem(item, file)
		if err != nil {
			return nil, err
		}
		entries = append(entries, parsed...)
	}
	return entries, nil
}

func parseExcludeItem(item any, file string) ([]excludeEntry, error) {
	if glob, ok := item.(string); ok {
		if err := checkGlob(glob, file); err != nil {
			return nil, err
		}
		return []excludeEntry{{glob: glob}}, nil
	}
	obj, ok := item.(map[string]any)
	if !ok {
		return nil, fmt.Errorf(`%s: each "exclude" entry is a glob or {"paths": [...], "tools": [...]}`, file)
	}
	for _, key := range sortedKeys(obj) {
		if !slices.Contains(excludeEntryKeys, key) {
			return nil, fmt.Errorf(`%s: an "exclude" entry sets unknown key "%s"`, file, key)
		}
	}
	scope, err := excludeTools(obj["tools"], file)
	if err != nil {
		return nil, err
	}
	paths, ok := stringList(obj["paths"])
	if !ok {
		return nil, fmt.Errorf(`%s: an "exclude" entry needs "paths" as a non-empty list of strings`, file)
	}
	entries := make([]excludeEntry, 0, len(paths))
	for _, glob := range paths {
		if err := checkGlob(glob, file); err != nil {
			return nil, err
		}
		entries = append(entries, excludeEntry{glob: glob, tools: scope})
	}
	return entries, nil
}

func excludeTools(value any, file string) ([]string, error) {
	tools, ok := stringList(value)
	if !ok {
		return nil, fmt.Errorf(`%s: an "exclude" entry needs "tools" as a non-empty list of strings`, file)
	}
	for _, tool := range tools {
		if !slices.Contains(sections, tool) {
			return nil, fmt.Errorf(`%s: "exclude" entry tools must list some of %s, not "%s"`, file, strings.Join(sections, ", "), tool)
		}
		if !slices.Contains(excluding, tool) {
			return nil, fmt.Errorf(`%s: "%s" does not read "exclude"; set its scope in its own section`, file, tool)
		}
	}
	return tools, nil
}

// stringList returns value as a non-empty list of strings.
func stringList(value any) ([]string, bool) {
	items, ok := value.([]any)
	if !ok || len(items) == 0 {
		return nil, false
	}
	out := make([]string, 0, len(items))
	for _, item := range items {
		s, ok := item.(string)
		if !ok {
			return nil, false
		}
		out = append(out, s)
	}
	return out, true
}

func nonBlankStrings(value any) ([]string, bool) {
	items, ok := stringList(value)
	if !ok {
		return nil, false
	}
	for _, item := range items {
		if strings.TrimSpace(item) == "" {
			return nil, false
		}
	}
	return items, true
}

// checkGlob accepts only the subset every tool's matcher reads the same way: root-relative
// `/`-separated literals, `*` within a segment and `**` segments.
func checkGlob(glob, file string) error {
	portable := glob != ""
	for _, segment := range strings.Split(glob, "/") {
		if segment == "" || segment == "." || segment == ".." || !portableSegment.MatchString(segment) {
			portable = false
		}
	}
	if portable {
		return nil
	}
	return fmt.Errorf(`%s: exclude entry "%s" is outside the portable subset: root-relative paths with "*" inside a segment and "**" segments, no leading or trailing "/", "!", "?", "[]" or "{}". Write a directory anywhere as "**/name/**"`, file, glob)
}

// tomlList renders strings as a TOML array. JSON string escapes are valid TOML basic strings; TOML
// also forbids a raw DEL, which JSON leaves alone.
func tomlList(items []string) string {
	quoted := make([]string, 0, len(items))
	for _, item := range items {
		var b bytes.Buffer
		enc := json.NewEncoder(&b)
		enc.SetEscapeHTML(false)
		_ = enc.Encode(item)
		quoted = append(quoted, strings.ReplaceAll(strings.TrimSuffix(b.String(), "\n"), "\x7f", `\u007F`))
	}
	return "[" + strings.Join(quoted, ", ") + "]"
}

func gitTopLevel(ctx context.Context, cwd string) (string, error) {
	cmd := exec.CommandContext(ctx, "git", "rev-parse", "--show-toplevel")
	cmd.Dir = cwd
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	out, err := cmd.Output()
	var exitErr *exec.ExitError
	if errors.As(err, &exitErr) {
		return "", fmt.Errorf("%s is not inside a Git work tree, where %s lives", cwd, StandardsFile)
	}
	if err != nil {
		return "", fmt.Errorf("cannot run git: %w", err)
	}
	return strings.TrimSpace(string(out)), nil
}

// superseded maps config file names standards.json replaces to the key that holds their settings.
var superseded = []struct {
	pattern *regexp.Regexp
	key     string
	// rootOnly marks code-form configs, which are source anywhere below the root.
	rootOnly bool
}{
	{regexp.MustCompile(`^\.oxlintrc\.jsonc?$`), "oxlint", false},
	{regexp.MustCompile(`^\.oxfmtrc\.jsonc?$`), "oxfmt", false},
	{regexp.MustCompile(`^\.oxfmtignore$`), "exclude", false},
	{regexp.MustCompile(`^\.?knip\.jsonc?$`), "knip", false},
	{regexp.MustCompile(`^\.jscpd\.json$`), "dupes", false},
	{regexp.MustCompile(`^cccc\.toml$`), "codequality", false},
	{regexp.MustCompile(`^structure-lint\.toml$`), "structure", false},
	{regexp.MustCompile(`^\.unknot\.json$`), "structure", false},
	{regexp.MustCompile(`^\.standards\.json$`), "minVersion", false},
	{regexp.MustCompile(`^standards\.json$`), "the root standards.json", false},
	{regexp.MustCompile(`^oxlint\.config\.[^/]+$`), "oxlint", true},
	{regexp.MustCompile(`^oxfmt\.config\.[^/]+$`), "oxfmt", true},
	{regexp.MustCompile(`^knip\.config\.[^/]+$|^knip\.[cm]?[jt]s$`), "knip", true},
}

// rejectSuperseded fails when Git tracks, or would add, a config file standards.json replaces. The
// one exemption is an inactive tree: a directory under a global exclude entry ending in "/**".
func rejectSuperseded(ctx context.Context, root string, excluded []string) error {
	cmd := exec.CommandContext(ctx, "git", "ls-files", "-z", "--cached", "--others", "--exclude-standard")
	cmd.Dir = root
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	out, err := cmd.Output()
	if err != nil {
		return fmt.Errorf("cannot list files with git in %s: %s", root, strings.TrimSpace(stderr.String()))
	}
	subtrees := make([]string, 0, len(excluded))
	for _, glob := range excluded {
		if strings.HasSuffix(glob, "/**") {
			subtrees = append(subtrees, strings.TrimSuffix(glob, "/**"))
		}
	}
	for _, file := range strings.Split(string(out), "\x00") {
		key := supersededKey(file)
		if key == "" || file == StandardsFile || inactive(subtrees, path.Dir(file)) {
			continue
		}
		return fmt.Errorf(`%s is superseded by standards.json: move its settings to "%s" and delete it`, file, key)
	}
	return nil
}

func supersededKey(file string) string {
	if file == "" {
		return ""
	}
	nested := strings.Contains(file, "/")
	for _, entry := range superseded {
		if entry.rootOnly && nested {
			continue
		}
		if entry.pattern.MatchString(path.Base(file)) {
			return entry.key
		}
	}
	return ""
}

// inactive reports whether dir, or one of its ancestors below the root, is a directory a global
// "<dir>/**" entry excludes whole. A root file is never inactive.
func inactive(subtrees []string, dir string) bool {
	if dir == "." {
		return false
	}
	segments := strings.Split(dir, "/")
	for _, subtree := range subtrees {
		glob := strings.Split(subtree, "/")
		for depth := 1; depth <= len(segments); depth++ {
			if matchSegments(glob, segments[:depth]) {
				return true
			}
		}
	}
	return false
}

// matchSegments matches a portable glob against a path: "**" spans any number of segments and "*"
// stays within one.
func matchSegments(glob, segments []string) bool {
	if len(glob) == 0 {
		return len(segments) == 0
	}
	if glob[0] == "**" {
		for skip := 0; skip <= len(segments); skip++ {
			if matchSegments(glob[1:], segments[skip:]) {
				return true
			}
		}
		return false
	}
	if len(segments) == 0 {
		return false
	}
	ok, err := path.Match(glob[0], segments[0])
	return err == nil && ok && matchSegments(glob[1:], segments[1:])
}
