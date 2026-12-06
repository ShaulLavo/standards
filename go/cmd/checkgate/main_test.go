package main

import (
	"bytes"
	"encoding/json"
	"os"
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
	code := run([]string{"golangci", "--cwd", dir}, strings.NewReader(""), &stdout, &stderr)
	if code != baseline.ExitPass || !strings.Contains(stdout.String(), "checked 1 files, no findings") {
		t.Fatalf("expected clean golangci pass, got code=%d stdout=%q stderr=%q", code, stdout.String(), stderr.String())
	}

	// Reject overriding flag
	stdout.Reset()
	stderr.Reset()
	code = run([]string{"golangci", "--cwd", dir, "--no-config"}, strings.NewReader(""), &stdout, &stderr)
	if code != baseline.ExitError || !strings.Contains(stderr.String(), "rejected argument") {
		t.Fatalf("expected rejected flag exit 2, got code=%d stderr=%q", code, stderr.String())
	}
}
