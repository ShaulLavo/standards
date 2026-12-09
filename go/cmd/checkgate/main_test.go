package main

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/ShaulLavo/standards/go/baseline"
	"github.com/ShaulLavo/standards/go/tools"
)

func TestCLIToolsJSON(t *testing.T) {
	var stdout, stderr bytes.Buffer
	code := run([]string{"tools", "--json"}, strings.NewReader(""), &stdout, &stderr)
	if code != baseline.ExitPass {
		t.Fatalf("tools --json failed (%d): %s", code, stderr.String())
	}
	var manifest tools.Manifest
	if err := json.Unmarshal(stdout.Bytes(), &manifest); err != nil {
		t.Fatalf("unmarshal tools --json: %v", err)
	}
	if len(manifest.Tools) != 8 {
		t.Fatalf("expected 8 tools (4 golangci-lint + 4 structure-lint), got %d", len(manifest.Tools))
	}

	stdout.Reset()
	stderr.Reset()
	code = run([]string{"tools", "--bogus"}, strings.NewReader(""), &stdout, &stderr)
	if code != baseline.ExitError || !strings.Contains(stderr.String(), "rejected argument") {
		t.Fatalf("expected rejected argument exit 2, got code=%d stderr=%q", code, stderr.String())
	}
}

func TestCLICompareZeroModeAndZeroInputs(t *testing.T) {
	var stdout, stderr bytes.Buffer
	code := run(
		[]string{"compare"},
		strings.NewReader(`{"inputs":3,"coverage":"full","records":[]}`),
		&stdout,
		&stderr,
	)
	if code != baseline.ExitPass {
		t.Fatalf("expected pass, got %d stderr=%q", code, stderr.String())
	}

	stdout.Reset()
	stderr.Reset()
	code = run(
		[]string{"compare"},
		strings.NewReader(`{"inputs":0,"coverage":"full","records":[]}`),
		&stdout,
		&stderr,
	)
	if code != baseline.ExitFindings || !strings.Contains(stderr.String(), "zero inputs") {
		t.Fatalf("expected zero-inputs exit 1, got %d stderr=%q", code, stderr.String())
	}

	stdout.Reset()
	stderr.Reset()
	code = run(
		[]string{"compare"},
		strings.NewReader(`{"inputs":3,"coverage":"full","records":[{"key":"k1","measure":1}]}`),
		&stdout,
		&stderr,
	)
	if code != baseline.ExitFindings || !strings.Contains(stdout.String(), "has no baseline entry") {
		t.Fatalf("expected unlisted exit 1, got %d stdout=%q", code, stdout.String())
	}
}

func TestCLIGolangciPassAndFail(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "go.mod"), []byte("module example.com/demo\n\ngo 1.26.0\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	cfg := "version: \"2\"\nlinters:\n  default: none\n  enable:\n    - govet\n    - errcheck\n    - nolintlint\n"
	if err := os.WriteFile(filepath.Join(dir, ".golangci.yml"), []byte(cfg), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "demo.go"), []byte("package demo\n\nfunc Double(x int) int { return x * 2 }\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	var stdout, stderr bytes.Buffer
	code := run([]string{"golangci", "--cwd", dir, "--verbose"}, strings.NewReader(""), &stdout, &stderr)
	if code != baseline.ExitPass || !strings.Contains(stdout.String(), "passed, no findings") {
		t.Fatalf("expected clean golangci pass, got code=%d stdout=%q stderr=%q", code, stdout.String(), stderr.String())
	}

	// Reject overriding flags
	for _, blocked := range []string{"--no-config", "--output.json.path=stdout"} {
		stdout.Reset()
		stderr.Reset()
		code = run([]string{"golangci", "--cwd", dir, blocked}, strings.NewReader(""), &stdout, &stderr)
		if code != baseline.ExitError || !strings.Contains(stderr.String(), "rejected argument") {
			t.Fatalf("expected rejected flag %s exit 2, got code=%d stderr=%q", blocked, code, stderr.String())
		}
	}

	// Empty module fails closed (exit 2)
	emptyDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(emptyDir, "go.mod"), []byte("module example.com/empty\n\ngo 1.26.0\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(emptyDir, ".golangci.yml"), []byte(cfg), 0o600); err != nil {
		t.Fatal(err)
	}
	stdout.Reset()
	stderr.Reset()
	code = run([]string{"golangci", "--cwd", emptyDir}, strings.NewReader(""), &stdout, &stderr)
	if code != baseline.ExitError {
		t.Fatalf("expected empty module exit 2, got code=%d stdout=%q stderr=%q", code, stdout.String(), stderr.String())
	}

	// Build-tag-selected package passes both with run.build-tags in .golangci.yml and with CLI --build-tags
	taggedDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(taggedDir, "go.mod"), []byte("module example.com/tagged\n\ngo 1.26.0\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	taggedCfg := "version: \"2\"\nrun:\n  build-tags:\n    - integration\nlinters:\n  default: none\n  enable:\n    - govet\n    - nolintlint\n"
	if err := os.WriteFile(filepath.Join(taggedDir, ".golangci.yml"), []byte(taggedCfg), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(taggedDir, "int.go"), []byte("//go:build integration\n\npackage tagged\n\nfunc Value() int { return 42 }\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	stdout.Reset()
	stderr.Reset()
	code = run([]string{"golangci", "--cwd", taggedDir}, strings.NewReader(""), &stdout, &stderr)
	if code != baseline.ExitPass || !strings.Contains(stdout.String(), "passed, no findings") {
		t.Fatalf("expected config build-tag golangci pass, got code=%d stdout=%q stderr=%q", code, stdout.String(), stderr.String())
	}
}

func TestCLIGolangciTypedDomainRules(t *testing.T) {
	goRoot, err := os.OpenRoot(filepath.Join("..", ".."))
	if err != nil {
		t.Fatalf("open go module root: %v", err)
	}
	defer func() { _ = goRoot.Close() }()
	sharedCfg, err := goRoot.ReadFile(".golangci.yml")
	if err != nil {
		t.Fatalf("read shared .golangci.yml: %v", err)
	}

	writeModule := func(t *testing.T, src string) string {
		t.Helper()
		dir := t.TempDir()
		modRoot, err := os.OpenRoot(dir)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = modRoot.Close() }()
		if err := modRoot.WriteFile("go.mod", []byte("module example.com/domains\n\ngo 1.26.0\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := modRoot.WriteFile(".golangci.yml", sharedCfg, 0o600); err != nil {
			t.Fatal(err)
		}
		if err := modRoot.WriteFile("domains.go", []byte(src), 0o600); err != nil {
			t.Fatal(err)
		}
		return dir
	}

	cases := []struct {
		name     string
		src      string
		wantCode int
		wantOut  string
	}{
		{
			name: "usestdlibvars rejects raw HTTP method literal",
			src: `// Package domains exercises shared golangci-lint rules.
package domains

import "net/http"

func IsGet(req *http.Request) bool {
	return req.Method == "GET"
}
`,
			wantCode: baseline.ExitFindings,
			wantOut:  "usestdlibvars",
		},
		{
			name: "iotamixing rejects mixed iota and explicit const block",
			src: `// Package domains exercises shared golangci-lint rules.
package domains

type Mode int

const (
	ModeAuto Mode = iota
	ModeManual
	ModeCustom = 99
)
`,
			wantCode: baseline.ExitFindings,
			wantOut:  "iotamixing",
		},
		{
			name: "exhaustive rejects missing enum variant without default",
			src: `// Package domains exercises shared golangci-lint rules.
package domains

type State int

const (
	StatePending State = iota
	StateRunning
	StateDone
)

func Label(s State) string {
	switch s {
	case StatePending:
		return "pending"
	case StateRunning:
		return "running"
	}
	return ""
}
`,
			wantCode: baseline.ExitFindings,
			wantOut:  "exhaustive",
		},
		{
			name: "exhaustive allows switch with explicit default branch",
			src: `// Package domains exercises shared golangci-lint rules.
package domains

import "net/http"

type State int

const (
	StatePending State = iota
	StateRunning
	StateDone
)

func Label(s State) string {
	switch s {
	case StatePending:
		return "pending"
	default:
		return "other"
	}
}

func IsGet(req *http.Request) bool {
	return req.Method == http.MethodGet
}
`,
			wantCode: baseline.ExitPass,
			wantOut:  "passed, no findings",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			dir := writeModule(t, tc.src)
			var stdout, stderr bytes.Buffer
			code := run([]string{"golangci", "--cwd", dir}, strings.NewReader(""), &stdout, &stderr)
			if code != tc.wantCode || !strings.Contains(stdout.String(), tc.wantOut) {
				t.Fatalf("got code=%d (want %d), want %q in stdout=%q stderr=%q", code, tc.wantCode, tc.wantOut, stdout.String(), stderr.String())
			}
		})
	}
}

func TestCLICompareRelativeBaselineWithDefaultCwd(t *testing.T) {
	repo := standardsDir(t)
	gitRun := func(args ...string) {
		t.Helper()
		cmd := exec.CommandContext(context.Background(), "git", args...) // #nosec G204 -- Test helper invokes git with fixed arguments.
		cmd.Dir = repo
		cmd.Env = []string{
			"PATH=" + os.Getenv("PATH"),
			"HOME=" + repo,
			"GIT_CONFIG_NOSYSTEM=1",
			"GIT_AUTHOR_NAME=Test",
			"GIT_AUTHOR_EMAIL=test@example.com",
			"GIT_COMMITTER_NAME=Test",
			"GIT_COMMITTER_EMAIL=test@example.com",
		}
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v\n%s", args, err, string(out))
		}
	}
	gitRun("init", "-b", "main")
	baseJSON := `{"version":1,"entries":[{"key":"k1","allowance":1,"reason":"tracked legacy finding"}]}` + "\n"
	if err := os.WriteFile(filepath.Join(repo, "base.json"), []byte(baseJSON), 0o600); err != nil {
		t.Fatal(err)
	}
	pkgDir := filepath.Join(repo, "pkg")
	if err := os.MkdirAll(pkgDir, 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(pkgDir, "keep.txt"), []byte("ok\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	gitRun("add", "base.json", "pkg/keep.txt")
	gitRun("commit", "-m", "init")
	gitRun("update-ref", "refs/remotes/origin/main", "HEAD")

	scanJSON := `{"inputs":2,"coverage":"full","records":[{"key":"k1","measure":1}]}` + "\n"
	if err := os.WriteFile(filepath.Join(repo, "scan.json"), []byte(scanJSON), 0o600); err != nil {
		t.Fatal(err)
	}

	t.Setenv("GITHUB_ACTIONS", "")
	t.Chdir(repo)
	var stdout, stderr bytes.Buffer
	code := run([]string{"compare", "--baseline", "base.json", "--scan", "scan.json"}, strings.NewReader(""), &stdout, &stderr)
	if code != baseline.ExitPass {
		t.Fatalf("expected relative compare pass from repo root, got code=%d stdout=%q stderr=%q", code, stdout.String(), stderr.String())
	}

	// Subdirectory via --cwd pkg
	stdout.Reset()
	stderr.Reset()
	code = run([]string{"compare", "--cwd", "pkg", "--baseline", "../base.json", "--scan", "../scan.json"}, strings.NewReader(""), &stdout, &stderr)
	if code != baseline.ExitPass {
		t.Fatalf("expected relative compare pass with --cwd pkg, got code=%d stdout=%q stderr=%q", code, stdout.String(), stderr.String())
	}

	// Subdirectory as default cwd
	t.Chdir(pkgDir)
	stdout.Reset()
	stderr.Reset()
	code = run([]string{"compare", "--baseline", "../base.json", "--scan", "../scan.json"}, strings.NewReader(""), &stdout, &stderr)
	if code != baseline.ExitPass {
		t.Fatalf("expected relative compare pass from inside pkg, got code=%d stdout=%q stderr=%q", code, stdout.String(), stderr.String())
	}
}

func TestCLICompareDotDotAfterSymlink(t *testing.T) {
	repo := standardsDir(t)
	actualSub := filepath.Join(repo, "actual", "sub")
	if err := os.MkdirAll(actualSub, 0o750); err != nil {
		t.Fatal(err)
	}
	gitRun := func(args ...string) {
		t.Helper()
		cmd := exec.CommandContext(context.Background(), "git", args...) // #nosec G204 -- Test helper invokes git with fixed arguments.
		cmd.Dir = repo
		cmd.Env = []string{
			"PATH=" + os.Getenv("PATH"),
			"GIT_CONFIG_NOSYSTEM=1",
			"GIT_CONFIG_GLOBAL=/dev/null",
			"GIT_AUTHOR_NAME=Test",
			"GIT_AUTHOR_EMAIL=test@example.invalid",
			"GIT_COMMITTER_NAME=Test",
			"GIT_COMMITTER_EMAIL=test@example.invalid",
		}
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v\n%s", args, err, string(out))
		}
	}
	gitRun("init", "-q", "-b", "main")
	rootBlob := `{"entries":[{"key":"root-only","allowance":1,"reason":"root"}]}` + "\n"
	actualBlob := `{"entries":[{"key":"actual-only","allowance":1,"reason":"actual"}]}` + "\n"
	if err := os.WriteFile(filepath.Join(repo, "gates.json"), []byte(rootBlob), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(repo, "actual", "gates.json"), []byte(actualBlob), 0o600); err != nil {
		t.Fatal(err)
	}
	gitRun("add", "gates.json", "actual/gates.json")
	gitRun("commit", "-m", "init")
	gitRun("update-ref", "refs/remotes/origin/main", "HEAD")

	linkDir := filepath.Join(repo, "link")
	if err := os.Symlink(actualSub, linkDir); err != nil {
		t.Fatal(err)
	}

	t.Setenv("GITHUB_ACTIONS", "")
	rootScan := `{"inputs":2,"coverage":"full","records":[{"key":"root-only","measure":1}]}` + "\n"
	actualScan := `{"inputs":2,"coverage":"full","records":[{"key":"actual-only","measure":1}]}` + "\n"
	if err := os.WriteFile(filepath.Join(repo, "scan.json"), []byte(rootScan), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(repo, "actual", "scan.json"), []byte(actualScan), 0o600); err != nil {
		t.Fatal(err)
	}
	rawAbs := linkDir + string(filepath.Separator) + ".." + string(filepath.Separator) + "gates.json"
	rawAbsScan := linkDir + string(filepath.Separator) + ".." + string(filepath.Separator) + "scan.json"
	linkParentCwd := linkDir + string(filepath.Separator) + ".."
	for _, tc := range []struct {
		name string
		args []string
	}{
		{"absolute link/../gates.json", []string{"compare", "--cwd", repo, "--baseline", rawAbs, "--scan", rawAbsScan}},
		{"relative link/../gates.json from repo", []string{"compare", "--cwd", repo, "--baseline", "link/../gates.json", "--scan", "link/../scan.json"}},
		{"relative ../gates.json from repo/link", []string{"compare", "--cwd", linkDir, "--baseline", "../gates.json", "--scan", "../scan.json"}},
		{"relative gates.json from repo/link/..", []string{"compare", "--cwd", linkParentCwd, "--baseline", "gates.json", "--scan", "scan.json"}},
	} {
		var stdout, stderr bytes.Buffer
		code := run(tc.args, strings.NewReader(""), &stdout, &stderr)
		if code != baseline.ExitPass {
			t.Fatalf("%s: expected pass against actual/gates.json and actual/scan.json, got code=%d stdout=%q stderr=%q", tc.name, code, stdout.String(), stderr.String())
		}
	}
}

func TestCLIStructureEndToEnd(t *testing.T) {
	tool, err := tools.StructureLintToolForHost()
	if err != nil {
		t.Skip(err)
	}
	cache := t.TempDir()
	t.Setenv("XDG_CACHE_HOME", cache)
	t.Setenv("GITHUB_ACTIONS", "")

	// 1. Clean Go module passes in zero mode.
	cleanDir := standardsDir(t)
	writeTestFiles(t, cleanDir, map[string]string{
		"go.mod":  "module example.com/clean\n\ngo 1.26.0\n",
		"main.go": "package main\n\nfunc main() {}\n",
	})
	var stdout, stderr bytes.Buffer
	code := run([]string{"structure", "--cwd", cleanDir}, strings.NewReader(""), &stdout, &stderr)
	if code != baseline.ExitPass || !strings.Contains(stdout.String(), "structure-lint "+tool.Version+" checked 1 file, no findings.") {
		t.Fatalf("expected clean pass, got code=%d stdout=%q stderr=%q", code, stdout.String(), stderr.String())
	}

	// 2. A leftover structure-lint.toml is superseded by the structure section.
	badCfgDir := standardsDir(t)
	writeTestFiles(t, badCfgDir, map[string]string{
		"go.mod":              "module example.com/badcfg\n\ngo 1.26.0\n",
		"main.go":             "package main\n\nfunc main() {}\n",
		"structure-lint.toml": "[rules]\nlong-file = false\n",
	})
	stdout.Reset()
	stderr.Reset()
	if code := run([]string{"structure", "--cwd", badCfgDir}, strings.NewReader(""), &stdout, &stderr); code != baseline.ExitError || !strings.Contains(stderr.String(), "structure-lint.toml is superseded by standards.json") {
		t.Fatalf("expected exit 2 on leftover structure-lint.toml, got code=%d stderr=%q", code, stderr.String())
	}

	// 2b. Root-relative excludes match repository paths when a subdirectory is scanned, and leave
	// a sibling with a similar name in scope.
	scoped := standardsDir(t)
	writeTestFiles(t, scoped, map[string]string{
		"standards.json":   `{"exclude": ["pkg/legacy/**"]}`,
		"pkg/go.mod":       "module example.com/scoped\n\ngo 1.26.0\n",
		"pkg/ok.go":        "package scoped\n\nconst OK = 1\n",
		"pkg/legacy/x.go":  "package legacy\n\nconst X = 1\n",
		"pkg/legacy2/y.go": "package legacy2\n\nconst Y = 1\n",
	})
	stdout.Reset()
	stderr.Reset()
	if code := run([]string{"structure", "--cwd", filepath.Join(scoped, "pkg")}, strings.NewReader(""), &stdout, &stderr); code != baseline.ExitPass || !strings.Contains(stdout.String(), "checked 2 files, no findings.") {
		t.Fatalf("expected the excluded subtree to drop out of scope, got code=%d stdout=%q stderr=%q", code, stdout.String(), stderr.String())
	}

	// 2b'. structure.projects lists projects of every language. A Go scan keeps the Go modules under
	// its directory, so a listed nested module is scanned, and a list with no Go module under the
	// scanned directory fails closed instead of silently scanning something else.
	mixed := standardsDir(t)
	writeTestFiles(t, mixed, map[string]string{
		"standards.json":     `{"structure": {"projects": ["one/tsconfig.json", "two/tools"]}}`,
		"one/tsconfig.json":  "{}\n",
		"one/a.ts":           "export const a = 1\n",
		"two/go.mod":         "module example.com/two\n\ngo 1.26.0\n",
		"two/two.go":         "package two\n\nconst Two = 2\n",
		"two/tools/go.mod":   "module example.com/two/tools\n\ngo 1.26.0\n",
		"two/tools/state.go": renderNumericSwitchGo(3),
	})
	stdout.Reset()
	stderr.Reset()
	if code := run([]string{"structure", "--cwd", filepath.Join(mixed, "two")}, strings.NewReader(""), &stdout, &stderr); code != baseline.ExitFindings || !strings.Contains(stdout.String(), "magic-numeric-branch [go] tools/state.go") {
		t.Fatalf("expected the listed nested module to be scanned, got code=%d stdout=%q stderr=%q", code, stdout.String(), stderr.String())
	}
	writeTestFiles(t, mixed, map[string]string{"standards.json": `{"structure": {"projects": ["one/tsconfig.json"]}}`})
	stdout.Reset()
	stderr.Reset()
	if code := run([]string{"structure", "--cwd", filepath.Join(mixed, "two")}, strings.NewReader(""), &stdout, &stderr); code != baseline.ExitError || !strings.Contains(stderr.String(), "no project in") {
		t.Fatalf("expected exit 2 when no listed project lies under the scan, got code=%d stdout=%q stderr=%q", code, stdout.String(), stderr.String())
	}

	// 2d. Untracked files Git ignores drop out, by rules from any .gitignore; tracked files stay.
	ignoredRepo := standardsDir(t)
	writeTestFiles(t, ignoredRepo, map[string]string{
		".gitignore":      "/pkg/staged/\n/pkg/keep/\n",
		"pkg/.gitignore":  "!/keep/\n",
		"pkg/go.mod":      "module example.com/pkg\n\ngo 1.26.0\n",
		"pkg/a.go":        "package pkg\n\nconst A = 1\n",
		":(route)/go.mod": "module example.com/route\n\ngo 1.26.0\n",
		":(route)/r.go":   "package route\n\nconst R = 1\n",
	})
	initTestGitRepo(t, ignoredRepo)
	// Untracked: a staged copy under an ignored directory, and a file a nested .gitignore takes back.
	writeTestFiles(t, ignoredRepo, map[string]string{
		"pkg/staged/copy.go": "package staged\n\nconst Copy = 1\n",
		"pkg/keep/needed.go": "package keep\n\nconst Needed = 1\n",
	})
	stdout.Reset()
	stderr.Reset()
	if code := run([]string{"structure", "--cwd", filepath.Join(ignoredRepo, "pkg")}, strings.NewReader(""), &stdout, &stderr); code != baseline.ExitPass || !strings.Contains(stdout.String(), "checked 2 files, no findings.") {
		t.Fatalf("expected the ignored staged copy to drop out and the negated file to stay, got code=%d stdout=%q stderr=%q", code, stdout.String(), stderr.String())
	}
	// A directory name that looks like pathspec magic is still a literal path.
	stdout.Reset()
	stderr.Reset()
	if code := run([]string{"structure", "--cwd", filepath.Join(ignoredRepo, ":(route)")}, strings.NewReader(""), &stdout, &stderr); code != baseline.ExitPass || !strings.Contains(stdout.String(), "checked 1 file, no findings.") {
		t.Fatalf("expected the :(route) directory to be scanned literally, got code=%d stdout=%q stderr=%q", code, stdout.String(), stderr.String())
	}
	// An ignored name that isn't UTF-8 can't be excluded exactly, so the scan fails closed.
	writeTestFiles(t, ignoredRepo, map[string]string{".gitignore": "/pkg/staged/\n/pkg/keep/\n/pkg/bad*\n", "pkg/bad\xff": ""})
	stdout.Reset()
	stderr.Reset()
	if code := run([]string{"structure", "--cwd", filepath.Join(ignoredRepo, "pkg")}, strings.NewReader(""), &stdout, &stderr); code != baseline.ExitError || !strings.Contains(stderr.String(), "isn't valid UTF-8") {
		t.Fatalf("expected exit 2 on a non-UTF-8 ignored name, got code=%d stdout=%q stderr=%q", code, stdout.String(), stderr.String())
	}
	// A wholly ignored directory keeps manifest discovery out, so its broken go.mod isn't read.
	ignoredModule := standardsDir(t)
	writeTestFiles(t, ignoredModule, map[string]string{
		".gitignore":       "/pkg/staged/\n",
		"pkg/clean/go.mod": "module example.com/clean\n\ngo 1.26.0\n",
		"pkg/clean/c.go":   "package clean\n\nconst C = 1\n",
	})
	initTestGitRepo(t, ignoredModule)
	writeTestFiles(t, ignoredModule, map[string]string{"pkg/staged/go.mod": "not a go.mod\n"})
	stdout.Reset()
	stderr.Reset()
	if code := run([]string{"structure", "--cwd", filepath.Join(ignoredModule, "pkg")}, strings.NewReader(""), &stdout, &stderr); code != baseline.ExitPass {
		t.Fatalf("expected the ignored module to be skipped, got code=%d stdout=%q stderr=%q", code, stdout.String(), stderr.String())
	}

	// 2c. Without standards.json the gate fails closed.
	bare := t.TempDir()
	testGit(t, bare, "init", "-q", "-b", "main")
	writeTestFiles(t, bare, map[string]string{"main.go": "package main\n\nfunc main() {}\n"})
	stdout.Reset()
	stderr.Reset()
	if code := run([]string{"structure", "--cwd", bare}, strings.NewReader(""), &stdout, &stderr); code != baseline.ExitError || !strings.Contains(stderr.String(), "missing standards.json") {
		t.Fatalf("expected exit 2 without standards.json, got code=%d stderr=%q", code, stderr.String())
	}

	// 3. Reject unexpected positional args.
	stdout.Reset()
	stderr.Reset()
	if code := run([]string{"structure", "--cwd", cleanDir, "extra"}, strings.NewReader(""), &stdout, &stderr); code != baseline.ExitError {
		t.Fatalf("expected exit 2 on positional args, got code=%d", code)
	}

	// 4. Go scattered-string-domain finding, baseline allow, growth rejection, and --shrink.
	repo := standardsDir(t)
	writeTestFiles(t, repo, map[string]string{
		"go.mod": "module example.com/domains\n\ngo 1.26.0\n",
		"a.go": `package domains

func Route(state string) int {
	switch state {
	case "open":
		return 1
	case "closed":
		return 2
	}
	return 0
}
`,
		"b.go": `package domains

func IsOpen(state string) bool {
	if state == "open" {
		return true
	}
	return state == "open"
}
`,
	})
	stdout.Reset()
	stderr.Reset()
	code = run([]string{"structure", "--cwd", repo}, strings.NewReader(""), &stdout, &stderr)
	if code != baseline.ExitFindings || !strings.Contains(stdout.String(), "scattered-string-domain [go] .::open: measures 3 and has no baseline entry") {
		t.Fatalf("expected unbaselined finding of 3 sites, got code=%d stdout=%q stderr=%q", code, stdout.String(), stderr.String())
	}

	baselinePath := filepath.Join(repo, ".baselines", "structure-go.json")
	writeTestFiles(t, repo, map[string]string{
		".baselines/structure-go.json": "{\n  \"entries\": [\n    {\n      \"key\": \"scattered-string-domain [go] .::open\",\n      \"allowance\": 3,\n      \"reason\": \"migrate state strings to typed const\"\n    }\n  ]\n}\n",
	})
	initTestGitRepo(t, repo)

	stdout.Reset()
	stderr.Reset()
	if code := run([]string{"structure", "--cwd", repo}, strings.NewReader(""), &stdout, &stderr); code != baseline.ExitPass {
		t.Fatalf("expected baselined pass, got code=%d stdout=%q stderr=%q", code, stdout.String(), stderr.String())
	}

	// Growing from 3 -> 4 sites fails above allowance.
	writeTestFiles(t, repo, map[string]string{
		"b.go": `package domains

func IsOpen(state string) bool {
	if state == "open" {
		return true
	}
	if state == "open" {
		return true
	}
	return state == "open"
}
`,
	})
	stdout.Reset()
	stderr.Reset()
	if code := run([]string{"structure", "--cwd", repo}, strings.NewReader(""), &stdout, &stderr); code != baseline.ExitFindings || !strings.Contains(stdout.String(), "measures 4, above its allowance of 3") {
		t.Fatalf("expected growth failure, got code=%d stdout=%q stderr=%q", code, stdout.String(), stderr.String())
	}

	// Dropping 3 -> 2 sites ratchets .baselines/structure-go.json cleanly with --shrink.
	writeTestFiles(t, repo, map[string]string{
		"b.go": `package domains

func IsOpen(state string) bool {
	return state == "open"
}
`,
	})
	stdout.Reset()
	stderr.Reset()
	if code := run([]string{"structure", "--cwd", repo, "--shrink"}, strings.NewReader(""), &stdout, &stderr); code != baseline.ExitPass {
		t.Fatalf("expected --shrink pass, got code=%d stdout=%q stderr=%q", code, stdout.String(), stderr.String())
	}
	shrunkBytes, err := os.ReadFile(baselinePath) // #nosec G304 -- Test-owned baseline path.
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(shrunkBytes), `"allowance": 2`) {
		t.Fatalf("expected shrunk allowance 2, got:\n%s", string(shrunkBytes))
	}

	// 5. Corrupt cached archive fails closed (exit 2) and leaves baseline untouched.
	badCache := t.TempDir()
	t.Setenv("XDG_CACHE_HOME", badCache)
	if err := os.MkdirAll(filepath.Join(badCache, "standards"), 0o750); err != nil {
		t.Fatal(err)
	}
	corruptArchive := filepath.Join(badCache, "standards", "structure-lint_"+tool.Version+"_"+tool.Platform+".tar.gz")
	if err := os.WriteFile(corruptArchive, []byte("corrupt"), 0o600); err != nil {
		t.Fatal(err)
	}
	stdout.Reset()
	stderr.Reset()
	if code := run([]string{"structure", "--cwd", repo, "--shrink"}, strings.NewReader(""), &stdout, &stderr); code != baseline.ExitError || !strings.Contains(stderr.String(), "digest check") {
		t.Fatalf("expected corrupt cache exit 2, got code=%d stderr=%q", code, stderr.String())
	}
	afterCorrupt, err := os.ReadFile(baselinePath) // #nosec G304 -- Test-owned baseline path.
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(afterCorrupt, shrunkBytes) {
		t.Fatalf("corrupt cache run mutated baseline")
	}

	// 6. Go magic-numeric-branch threshold crossing, over-allowance growth, partial shrink, and threshold drop.
	t.Setenv("XDG_CACHE_HOME", cache)
	verifyGoMagicNumericBranch(t)
}

func renderNumericSwitchGo(count int) string {
	var b strings.Builder
	b.WriteString("package state\n\nfunc Label(code int) string {\n\tswitch code {\n")
	for i := range count {
		b.WriteString("\tcase ")
		b.WriteString(string(rune('0' + i)))
		b.WriteString(":\n\t\treturn \"s")
		b.WriteString(string(rune('0' + i)))
		b.WriteString("\"\n")
	}
	b.WriteString("\tdefault:\n\t\treturn \"other\"\n\t}\n}\n")
	return b.String()
}

func verifyGoMagicNumericBranch(t *testing.T) {
	t.Helper()
	var stdout, stderr bytes.Buffer

	// Threshold crossing (2 -> 3 unlisted) and over-allowance growth (3 -> 4).
	growthDir := standardsDir(t)
	writeTestFiles(t, growthDir, map[string]string{
		"go.mod":   "module example.com/state\n\ngo 1.26.0\n",
		"state.go": renderNumericSwitchGo(2),
	})
	if code := run([]string{"structure", "--cwd", growthDir}, strings.NewReader(""), &stdout, &stderr); code != baseline.ExitPass {
		t.Fatalf("expected 2-case Go switch pass, got code=%d stdout=%q stderr=%q", code, stdout.String(), stderr.String())
	}

	writeTestFiles(t, growthDir, map[string]string{"state.go": renderNumericSwitchGo(3)})
	stdout.Reset()
	stderr.Reset()
	if code := run([]string{"structure", "--cwd", growthDir}, strings.NewReader(""), &stdout, &stderr); code != baseline.ExitFindings || !strings.Contains(stdout.String(), "magic-numeric-branch [go] state.go: measures 3 and has no baseline entry") {
		t.Fatalf("expected 2 -> 3 unbaselined finding, got code=%d stdout=%q stderr=%q", code, stdout.String(), stderr.String())
	}

	writeTestFiles(t, growthDir, map[string]string{
		".baselines/structure-go.json": "{\n  \"entries\": [\n    {\n      \"key\": \"magic-numeric-branch [go] state.go\",\n      \"allowance\": 3,\n      \"reason\": \"replace numeric switch literals with named consts\"\n    }\n  ]\n}\n",
	})
	initTestGitRepo(t, growthDir)
	stdout.Reset()
	stderr.Reset()
	if code := run([]string{"structure", "--cwd", growthDir}, strings.NewReader(""), &stdout, &stderr); code != baseline.ExitPass {
		t.Fatalf("expected baselined 3-case switch pass, got code=%d stdout=%q stderr=%q", code, stdout.String(), stderr.String())
	}

	writeTestFiles(t, growthDir, map[string]string{"state.go": renderNumericSwitchGo(4)})
	stdout.Reset()
	stderr.Reset()
	if code := run([]string{"structure", "--cwd", growthDir}, strings.NewReader(""), &stdout, &stderr); code != baseline.ExitFindings || !strings.Contains(stdout.String(), "magic-numeric-branch [go] state.go: measures 4, above its allowance of 3") {
		t.Fatalf("expected 3 -> 4 growth failure, got code=%d stdout=%q stderr=%q", code, stdout.String(), stderr.String())
	}

	// Partial shrink (4 -> 3) and threshold drop (3 -> absent).
	shrinkDir := standardsDir(t)
	shrinkBaseline := filepath.Join(shrinkDir, ".baselines", "structure-go.json")
	writeTestFiles(t, shrinkDir, map[string]string{
		"go.mod":                       "module example.com/state\n\ngo 1.26.0\n",
		"state.go":                     renderNumericSwitchGo(4),
		".baselines/structure-go.json": "{\n  \"entries\": [\n    {\n      \"key\": \"magic-numeric-branch [go] state.go\",\n      \"allowance\": 4,\n      \"reason\": \"replace numeric switch literals with named consts\"\n    }\n  ]\n}\n",
	})
	initTestGitRepo(t, shrinkDir)
	stdout.Reset()
	stderr.Reset()
	if code := run([]string{"structure", "--cwd", shrinkDir}, strings.NewReader(""), &stdout, &stderr); code != baseline.ExitPass {
		t.Fatalf("expected baselined 4-case switch pass, got code=%d stdout=%q stderr=%q", code, stdout.String(), stderr.String())
	}

	type baselineEntry struct {
		Key       string `json:"key"`
		Allowance int    `json:"allowance"`
		Reason    string `json:"reason"`
	}
	type baselineDoc struct {
		Entries []baselineEntry `json:"entries"`
	}
	readBaseline := func(path string) baselineDoc {
		t.Helper()
		raw, err := os.ReadFile(path) // #nosec G304 -- Test-owned baseline path.
		if err != nil {
			t.Fatal(err)
		}
		var doc baselineDoc
		if err := json.Unmarshal(raw, &doc); err != nil {
			t.Fatalf("unmarshal baseline %s: %v", path, err)
		}
		if doc.Entries == nil {
			t.Fatalf("expected explicit JSON array for entries, got:\n%s", string(raw))
		}
		return doc
	}

	writeTestFiles(t, shrinkDir, map[string]string{"state.go": renderNumericSwitchGo(3)})
	stdout.Reset()
	stderr.Reset()
	if code := run([]string{"structure", "--cwd", shrinkDir, "--shrink"}, strings.NewReader(""), &stdout, &stderr); code != baseline.ExitPass {
		t.Fatalf("expected 4 -> 3 --shrink pass, got code=%d stdout=%q stderr=%q", code, stdout.String(), stderr.String())
	}
	partial := readBaseline(shrinkBaseline)
	if len(partial.Entries) != 1 || partial.Entries[0].Key != "magic-numeric-branch [go] state.go" || partial.Entries[0].Allowance != 3 {
		t.Fatalf("expected single entry with allowance 3, got: %+v", partial.Entries)
	}

	writeTestFiles(t, shrinkDir, map[string]string{"state.go": renderNumericSwitchGo(2)})
	stdout.Reset()
	stderr.Reset()
	if code := run([]string{"structure", "--cwd", shrinkDir, "--shrink"}, strings.NewReader(""), &stdout, &stderr); code != baseline.ExitPass {
		t.Fatalf("expected 3 -> absent --shrink pass, got code=%d stdout=%q stderr=%q", code, stdout.String(), stderr.String())
	}
	cleared := readBaseline(shrinkBaseline)
	if len(cleared.Entries) != 0 {
		t.Fatalf("expected empty entries array after dropping below threshold, got: %+v", cleared.Entries)
	}
}

func writeTestFiles(t *testing.T, root string, files map[string]string) {
	t.Helper()
	for rel, content := range files {
		full := filepath.Join(root, rel)
		if err := os.MkdirAll(filepath.Dir(full), 0o750); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(full, []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
	}
}

// standardsDir is a fresh Git work tree holding a default standards.json, with nothing committed.
func standardsDir(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	writeTestFiles(t, dir, map[string]string{"standards.json": "{}\n"})
	testGit(t, dir, "init", "-q", "-b", "main")
	return dir
}

func initTestGitRepo(t *testing.T, dir string) {
	t.Helper()
	testGit(t, dir, "init", "-q", "-b", "main")
	testGit(t, dir, "add", "-A")
	testGit(t, dir, "commit", "-m", "init")
	testGit(t, dir, "update-ref", "refs/remotes/origin/main", "HEAD")
}

func testGit(t *testing.T, dir string, args ...string) {
	t.Helper()
	cmd := exec.CommandContext(context.Background(), "git", args...) // #nosec G204 -- Test helper invokes git with fixed arguments.
	cmd.Dir = dir
	cmd.Env = []string{
		"PATH=" + os.Getenv("PATH"),
		"GIT_CONFIG_NOSYSTEM=1",
		"GIT_CONFIG_GLOBAL=/dev/null",
		"GIT_AUTHOR_NAME=Test",
		"GIT_AUTHOR_EMAIL=test@example.invalid",
		"GIT_COMMITTER_NAME=Test",
		"GIT_COMMITTER_EMAIL=test@example.invalid",
	}
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("git %v: %v\n%s", args, err, string(out))
	}
}
