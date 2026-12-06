package tools_test

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/ShaulLavo/standards/go/tools"
)

func TestManifestJSONMatchesSchema(t *testing.T) {
	raw, err := tools.ManifestJSON()
	if err != nil {
		t.Fatalf("ManifestJSON: %v", err)
	}
	var parsed tools.Manifest
	if err := json.Unmarshal(raw, &parsed); err != nil {
		t.Fatalf("unmarshal manifest: %v", err)
	}
	if len(parsed.Tools) != 4 {
		t.Fatalf("expected 4 platform entries, got %d", len(parsed.Tools))
	}
	seen := make(map[string]bool)
	for _, tool := range parsed.Tools {
		if tool.Name != "golangci-lint" || tool.Version != tools.GolangciLintVersion {
			t.Fatalf("unexpected tool metadata: %+v", tool)
		}
		if len(tool.SHA256) != 64 || !strings.HasPrefix(tool.URL, "https://") {
			t.Fatalf("invalid archive metadata: %+v", tool)
		}
		seen[tool.Platform] = true
	}
	for _, want := range []string{"linux-x64", "linux-arm64", "darwin-x64", "darwin-arm64"} {
		if !seen[want] {
			t.Fatalf("missing platform %s", want)
		}
	}
}

func TestRejectOverridingArgs(t *testing.T) {
	for _, bad := range [][]string{
		{"-c", "other.yml"},
		{"--config=other.yml"},
		{"--no-config"},
		{"--disable=errcheck"},
		{"--disable-all"},
		{"--enable-only=govet"},
		{"--max-issues-per-linter=5"},
		{"--max-same-issues=1"},
		{"--issues-exit-code=0"},
		{"--tests=false"},
	} {
		if err := tools.RejectOverridingArgs(bad); err == nil {
			t.Fatalf("expected rejection for %v", bad)
		}
	}
	if err := tools.RejectOverridingArgs([]string{"./...", "--timeout=5m"}); err != nil {
		t.Fatalf("unexpected rejection for valid args: %v", err)
	}
}

func TestResolveRejectsMismatchedExplicitBinary(t *testing.T) {
	dir := t.TempDir()
	fake := filepath.Join(dir, "golangci-lint")
	script := "#!/bin/sh\necho 'golangci-lint has version 2.9.0 built with go1.26.0'\n"
	if err := os.WriteFile(fake, []byte(script), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(fake, 0o700); err != nil { // #nosec G302 -- Test helper makes fake golangci-lint binary executable.
		t.Fatal(err)
	}
	t.Setenv("GOLANGCI_LINT_BIN", fake)
	if _, err := tools.ResolveGolangciLint(dir); err == nil || !strings.Contains(err.Error(), "version mismatch") {
		t.Fatalf("expected version mismatch error, got %v", err)
	}
}

func TestEnsureCachedToolRejectsCorruptArchive(t *testing.T) {
	tool, err := tools.ToolForHost()
	if err != nil {
		t.Skip(err)
	}
	cache := t.TempDir()
	dir := filepath.Join(cache, tool.Name+"-"+tool.Version+"-"+tool.Platform)
	if err := os.MkdirAll(dir, 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, tool.Name+".tar.gz"), []byte("corrupt"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := tools.EnsureCachedTool(tool, cache); err == nil || !strings.Contains(err.Error(), "digest check") {
		t.Fatalf("expected digest check error, got %v", err)
	}
}

func TestCountGoInputsFailsOnEmptyPackage(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "go.mod"), []byte("module example.com/empty\n\ngo 1.26.0\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := tools.CountGoInputs(dir, []string{"./..."}, nil); err == nil {
		t.Fatal("expected error for empty module")
	}
}

func TestParseGolangciSelectionAndBuildTags(t *testing.T) {
	sel := tools.ParseGolangciSelection([]string{
		"--build-tags=integration",
		"--build-tags",
		"extra,smoke",
		"--new-from-rev",
		"HEAD",
		"--output.json.path",
		"out.json",
		"./pkg/...",
	})
	if strings.Join(sel.BuildTags, ",") != "integration,extra,smoke" {
		t.Fatalf("unexpected build tags: %v", sel.BuildTags)
	}
	if sel.JSONOutput != "out.json" {
		t.Fatalf("unexpected json output: %q", sel.JSONOutput)
	}
	if len(sel.Packages) != 1 || sel.Packages[0] != "./pkg/..." {
		t.Fatalf("unexpected packages: %v", sel.Packages)
	}
}

func TestCountGoInputsIncludesBuildTagsAndCgoFiles(t *testing.T) {
	taggedDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(taggedDir, "go.mod"), []byte("module example.com/tagged\n\ngo 1.26.0\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(taggedDir, "integration.go"), []byte("//go:build integration\n\npackage tagged\n\nfunc Ok() int { return 1 }\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := tools.CountGoInputs(taggedDir, []string{"./..."}, nil); err == nil {
		t.Fatal("expected zero inputs without build tag")
	}
	n, err := tools.CountGoInputs(taggedDir, []string{"./..."}, []string{"integration"})
	if err != nil || n != 1 {
		t.Fatalf("expected 1 input with integration tag, got n=%d err=%v", n, err)
	}

	cgoDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(cgoDir, "go.mod"), []byte("module example.com/cgopkg\n\ngo 1.26.0\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(cgoDir, "bridge.go"), []byte("package cgopkg\n\nimport \"C\"\n\nfunc Ready() bool { return true }\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	n, err = tools.CountGoInputs(cgoDir, []string{"./..."}, nil)
	if err != nil || n != 1 {
		t.Fatalf("expected 1 cgo input, got n=%d err=%v", n, err)
	}
}

func TestVerifyGolangciReport(t *testing.T) {
	valid := []byte(`{"Issues":[],"Report":{"Linters":[{"Name":"govet","Enabled":true}]}}`)
	if err := tools.VerifyGolangciReport(valid); err != nil {
		t.Fatalf("expected valid report to pass: %v", err)
	}
	for _, bad := range []string{
		``,
		`{}`,
		`{"Issues":null,"Report":{"Linters":[{"Name":"govet","Enabled":true}]}}`,
		`{"Issues":[{"FromLinter":"govet"}],"Report":{"Linters":[{"Name":"govet","Enabled":true}]}}`,
		`{"Issues":[],"Report":{"Linters":[{"Name":"govet","Enabled":false}]}}`,
	} {
		if err := tools.VerifyGolangciReport([]byte(bad)); err == nil {
			t.Fatalf("expected error for %q", bad)
		}
	}
}

func TestVerifyConfigWithRealGolangciLint(t *testing.T) {
	bin, err := tools.ResolveGolangciLint("")
	if err != nil {
		t.Fatalf("ResolveGolangciLint: %v", err)
	}
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "go.mod"), []byte("module example.com/sample\n\ngo 1.26.0\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "main.go"), []byte("package sample\n\nfunc Add(a, b int) int { return a + b }\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	validCfg := filepath.Join(dir, ".golangci.yml")
	if err := os.WriteFile(validCfg, []byte("version: \"2\"\nlinters:\n  default: none\n  enable:\n    - govet\n    - nolintlint\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := tools.VerifyConfig(bin, dir, validCfg); err != nil {
		t.Fatalf("expected valid config to pass: %v", err)
	}
	badCfg := filepath.Join(dir, ".golangci-bad.yml")
	if err := os.WriteFile(badCfg, []byte("version: \"2\"\nlinters:\n  unknown_key: true\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := tools.VerifyConfig(bin, dir, badCfg); err == nil {
		t.Fatal("expected invalid config to fail verify")
	}
	n, err := tools.CountGoInputs(dir, []string{"./..."}, nil)
	if err != nil || n != 1 {
		t.Fatalf("expected 1 Go input, got n=%d err=%v", n, err)
	}
}
