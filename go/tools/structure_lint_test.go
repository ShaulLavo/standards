package tools_test

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"encoding/hex"
	"os"
	"path"
	"path/filepath"
	"strings"
	"testing"

	"github.com/ShaulLavo/standards/go/tools"
)

func TestEnsureVerifiedArchiveRejectsCorruptArchive(t *testing.T) {
	tool, err := tools.StructureLintToolForHost()
	if err != nil {
		t.Skip(err)
	}
	cache := t.TempDir()
	archivePath := filepath.Join(cache, path.Base(tool.URL))
	if err := os.WriteFile(archivePath, []byte("corrupt"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := tools.EnsureVerifiedArchive(tool, cache); err == nil || !strings.Contains(err.Error(), "digest check") {
		t.Fatalf("expected digest check error, got %v", err)
	}
}

func TestExtractFreshBinaryExtractsFreshAndRejectsCorruptArchive(t *testing.T) {
	var archiveBuf bytes.Buffer
	gz := gzip.NewWriter(&archiveBuf)
	tw := tar.NewWriter(gz)
	payload := []byte("#!/bin/sh\necho ok\n")
	if err := tw.WriteHeader(&tar.Header{
		Name: "structure-lint",
		Mode: 0o755,
		Size: int64(len(payload)),
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := tw.Write(payload); err != nil {
		t.Fatal(err)
	}
	if err := tw.Close(); err != nil {
		t.Fatal(err)
	}
	if err := gz.Close(); err != nil {
		t.Fatal(err)
	}
	sum := sha256.Sum256(archiveBuf.Bytes())
	dir := t.TempDir()
	archivePath := filepath.Join(dir, "structure-lint_test.tar.gz")
	if err := os.WriteFile(archivePath, archiveBuf.Bytes(), 0o600); err != nil {
		t.Fatal(err)
	}
	tool := tools.NativeTool{
		Name:   "structure-lint",
		Bin:    "structure-lint",
		SHA256: hex.EncodeToString(sum[:]),
	}

	tempA := t.TempDir()
	binA, err := tools.ExtractFreshBinary(archivePath, tool, tempA)
	if err != nil {
		t.Fatalf("ExtractFreshBinary A: %v", err)
	}
	tempB := t.TempDir()
	binB, err := tools.ExtractFreshBinary(archivePath, tool, tempB)
	if err != nil {
		t.Fatalf("ExtractFreshBinary B: %v", err)
	}
	if binA == binB {
		t.Fatalf("expected distinct fresh extraction paths, got %s", binA)
	}
	gotBytes, err := os.ReadFile(binA) // #nosec G304 -- Test-created extraction path.
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(gotBytes, payload) {
		t.Fatalf("unexpected extracted payload: %q", string(gotBytes))
	}

	badTool := tool
	badTool.SHA256 = strings.Repeat("0", 64)
	if _, err := tools.ExtractFreshBinary(archivePath, badTool, t.TempDir()); err == nil || !strings.Contains(err.Error(), "digest check") {
		t.Fatalf("expected digest failure before extraction, got %v", err)
	}
}

func TestParseStructureLintReportValidAndFailClosed(t *testing.T) {
	cleanJSON := `{"schema_version":2,"tool":{"name":"structure-lint","version":"0.1.3"},"complete":true,"files":2,"languages":{"go":2},"unresolved_internal":0,"findings":[]}`
	clean, err := tools.ParseStructureLintReport(0, []byte(cleanJSON), nil, "go")
	if err != nil {
		t.Fatalf("expected clean report to pass: %v", err)
	}
	if clean.Scan.Inputs() != 2 || len(clean.Scan.Records()) != 0 {
		t.Fatalf("unexpected clean scan: inputs=%d records=%v", clean.Scan.Inputs(), clean.Scan.Records())
	}

	findingJSON := `{"schema_version":2,"complete":true,"files":2,"languages":{"go":2},"unresolved_internal":0,"findings":[{"rule":"scattered-string-domain","language":"go","key":"[go] .::open","measure":3,"unit":"sites","title":"\"open\" is compared across 2 files","at":"a.go:4","notes":["a.go:4: compares \"open\" (2 sites)"],"body":[]}]}`
	withFinding, err := tools.ParseStructureLintReport(1, []byte(findingJSON), nil, "go")
	if err != nil {
		t.Fatalf("expected valid finding report to pass: %v", err)
	}
	recs := withFinding.Scan.Records()
	if len(recs) != 1 || recs[0].Key != "scattered-string-domain [go] .::open" || recs[0].Measure != 3 {
		t.Fatalf("unexpected finding records: %+v", recs)
	}

	cases := []struct {
		name     string
		exitCode int
		stdout   string
		stderr   string
		wantSub  string
	}{
		{"fatal exit 2", 2, "", "config error", "exit code 2"},
		{"malformed JSON", 0, "{truncated", "", "malformed JSON"},
		{"non-object JSON", 0, "[]", "", "expected a JSON object"},
		{"trailing garbage", 0, cleanJSON + " {}", "", "trailing data"},
		{"wrong schema_version", 0, `{"schema_version":1,"complete":true,"files":2,"languages":{"go":2},"unresolved_internal":0,"findings":[]}`, "", "schema_version"},
		{"quoted schema_version", 0, `{"schema_version":"2","complete":true,"files":2,"languages":{"go":2},"unresolved_internal":0,"findings":[]}`, "", "schema_version"},
		{"missing schema_version", 0, `{"complete":true,"files":2,"languages":{"go":2},"unresolved_internal":0,"findings":[]}`, "", "schema_version"},
		{"incomplete scan", 0, `{"schema_version":2,"complete":false,"files":2,"languages":{"go":2},"unresolved_internal":0,"findings":[]}`, "", "incomplete scan"},
		{"missing unresolved_internal", 0, `{"schema_version":2,"complete":true,"files":2,"languages":{"go":2},"findings":[]}`, "", "unresolved_internal"},
		{"miscapitalized UNRESOLVED_INTERNAL", 0, `{"schema_version":2,"complete":true,"files":2,"languages":{"go":2},"UNRESOLVED_INTERNAL":0,"findings":[]}`, "", "unresolved_internal"},
		{"quoted unresolved_internal", 0, `{"schema_version":2,"complete":true,"files":2,"languages":{"go":2},"unresolved_internal":"0","findings":[]}`, "", "unresolved_internal"},
		{"non-zero unresolved_internal", 0, `{"schema_version":2,"complete":true,"files":2,"languages":{"go":2},"unresolved_internal":1,"findings":[]}`, "", "unresolved_internal"},
		{"zero files", 0, `{"schema_version":2,"complete":true,"files":0,"languages":{"go":0},"unresolved_internal":0,"findings":[]}`, "", "invalid scanned file count"},
		{"quoted files", 0, `{"schema_version":2,"complete":true,"files":"1","languages":{"go":1},"unresolved_internal":0,"findings":[]}`, "", "invalid scanned file count"},
		{"miscapitalized FILES", 0, `{"schema_version":2,"complete":true,"FILES":2,"languages":{"go":2},"unresolved_internal":0,"findings":[]}`, "", "invalid scanned file count"},
		{"float files", 0, `{"schema_version":2,"complete":true,"files":2.5,"languages":{"go":2},"unresolved_internal":0,"findings":[]}`, "", "invalid scanned file count"},
		{"missing languages", 0, `{"schema_version":2,"complete":true,"files":2,"unresolved_internal":0,"findings":[]}`, "", `"languages" map`},
		{"quoted language count", 0, `{"schema_version":2,"complete":true,"files":1,"languages":{"go":"1"},"unresolved_internal":0,"findings":[]}`, "", "does not match report.files"},
		{"extra language", 0, `{"schema_version":2,"complete":true,"files":2,"languages":{"go":1,"ts":1},"unresolved_internal":0,"findings":[]}`, "", "expected only"},
		{"language count mismatch", 0, `{"schema_version":2,"complete":true,"files":3,"languages":{"go":2},"unresolved_internal":0,"findings":[]}`, "", "does not match report.files"},
		{"missing findings", 0, `{"schema_version":2,"complete":true,"files":2,"languages":{"go":2},"unresolved_internal":0}`, "", `"findings" list`},
		{"null findings", 0, `{"schema_version":2,"complete":true,"files":2,"languages":{"go":2},"unresolved_internal":0,"findings":null}`, "", `"findings" list`},
		{"blank finding key", 1, `{"schema_version":2,"complete":true,"files":2,"languages":{"go":2},"unresolved_internal":0,"findings":[{"rule":"long-file","language":"go","key":"   ","measure":10,"unit":"lines","title":"long","at":"a.go:1"}]}`, "", "finding missing a valid"},
		{"miscapitalized finding KEY", 1, `{"schema_version":2,"complete":true,"files":2,"languages":{"go":2},"unresolved_internal":0,"findings":[{"rule":"long-file","language":"go","KEY":"a.go","measure":10,"unit":"lines","title":"long","at":"a.go:1"}]}`, "", "finding missing a valid"},
		{"zero measure", 1, `{"schema_version":2,"complete":true,"files":2,"languages":{"go":2},"unresolved_internal":0,"findings":[{"rule":"long-file","language":"go","key":"a.go","measure":0,"unit":"lines","title":"long","at":"a.go:1"}]}`, "", "finding missing a valid"},
		{"quoted measure", 1, `{"schema_version":2,"complete":true,"files":2,"languages":{"go":2},"unresolved_internal":0,"findings":[{"rule":"long-file","language":"go","key":"a.go","measure":"9","unit":"lines","title":"long","at":"a.go:1"}]}`, "", "finding missing a valid"},
		{"float measure", 1, `{"schema_version":2,"complete":true,"files":2,"languages":{"go":2},"unresolved_internal":0,"findings":[{"rule":"long-file","language":"go","key":"a.go","measure":1.5,"unit":"lines","title":"long","at":"a.go:1"}]}`, "", "finding missing a valid"},
		{"null notes", 1, `{"schema_version":2,"complete":true,"files":2,"languages":{"go":2},"unresolved_internal":0,"findings":[{"rule":"long-file","language":"go","key":"a.go","measure":10,"unit":"lines","title":"long","at":"a.go:1","notes":null}]}`, "", "finding missing a valid"},
		{"null element in notes", 1, `{"schema_version":2,"complete":true,"files":2,"languages":{"go":2},"unresolved_internal":0,"findings":[{"rule":"long-file","language":"go","key":"a.go","measure":10,"unit":"lines","title":"long","at":"a.go:1","notes":[null]}]}`, "", "finding missing a valid"},
		{"out-of-scope finding language", 1, `{"schema_version":2,"complete":true,"files":2,"languages":{"go":2},"unresolved_internal":0,"findings":[{"rule":"long-file","language":"ts","key":"a.ts","measure":10,"unit":"lines","title":"long","at":"a.ts:1"}]}`, "", "out-of-scope language"},
		{"duplicate finding key", 1, `{"schema_version":2,"complete":true,"files":2,"languages":{"go":2},"unresolved_internal":0,"findings":[{"rule":"long-file","language":"go","key":"a.go","measure":10,"unit":"lines","title":"long","at":"a.go:1"},{"rule":"long-file","language":"go","key":"a.go","measure":10,"unit":"lines","title":"long","at":"a.go:1"}]}`, "", "more than once"},
		{"exit 0 with findings", 0, findingJSON, "", "exited 0 but reported 1 findings"},
		{"exit 1 with zero findings", 1, cleanJSON, "", "exited 1 but reported 0 findings"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, err := tools.ParseStructureLintReport(tc.exitCode, []byte(tc.stdout), []byte(tc.stderr), "go")
			if err == nil || !strings.Contains(err.Error(), tc.wantSub) {
				t.Fatalf("expected error containing %q, got %v", tc.wantSub, err)
			}
		})
	}
}
