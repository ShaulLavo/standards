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
	if len(manifest.Tools) != 4 {
		t.Fatalf("expected 4 tools, got %d", len(manifest.Tools))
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
	repo := t.TempDir()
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
	repo := t.TempDir()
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
