package baseline_test

import (
	"bytes"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"sort"
	"strings"
	"testing"

	"github.com/ShaulLavo/standards/go/baseline"
)

var allowedCaseFields = map[string]bool{
	"description":      true,
	"scan":             true,
	"baseline":         true,
	"baselineText":     true,
	"baseBaseline":     true,
	"baseBaselineText": true,
	"expect":           true,
	"shrink":           true,
}

func TestComparisonCorpus(t *testing.T) {
	corpusDir := filepath.Join("..", "..", "tests", "comparison")
	entries, err := os.ReadDir(corpusDir)
	if err != nil {
		t.Fatalf("read corpus dir: %v", err)
	}
	var files []string
	for _, e := range entries {
		if !e.IsDir() && strings.HasSuffix(e.Name(), ".json") {
			files = append(files, e.Name())
		}
	}
	sort.Strings(files)
	if len(files) == 0 {
		t.Fatal("comparison corpus has no .json cases")
	}

	for _, file := range files {
		t.Run(file, func(t *testing.T) {
			runCorpusCase(t, filepath.Join(corpusDir, file))
		})
	}
}

func runCorpusCase(t *testing.T, path string) {
	t.Helper()
	rawBytes, err := os.ReadFile(path) // #nosec G304 -- Test reads checked-in corpus fixture files.
	if err != nil {
		t.Fatalf("read case: %v", err)
	}
	var raw map[string]json.RawMessage
	if err := json.Unmarshal(rawBytes, &raw); err != nil {
		t.Fatalf("parse case JSON: %v", err)
	}
	for field := range raw {
		if !allowedCaseFields[field] {
			t.Fatalf("unknown corpus field %q", field)
		}
	}

	var expected baseline.Comparison
	if err := json.Unmarshal(raw["expect"], &expected); err != nil {
		t.Fatalf("parse expect: %v", err)
	}
	if expected.Diagnostics == nil {
		expected.Diagnostics = []baseline.Diagnostic{}
	}

	scan, invalidDiags := baseline.ValidateScanJSON(raw["scan"])
	if len(invalidDiags) > 0 {
		got := baseline.Comparison{Verdict: baseline.VerdictInvalid, Diagnostics: invalidDiags}
		if !reflect.DeepEqual(got, expected) {
			t.Fatalf("invalid scan mismatch:\ngot:  %+v\nwant: %+v", got, expected)
		}
		if shrinkRaw, hasShrink := raw["shrink"]; hasShrink {
			var wantShrink baseline.Comparison
			if err := json.Unmarshal(shrinkRaw, &wantShrink); err != nil {
				t.Fatalf("parse shrink comparison: %v", err)
			}
			if !reflect.DeepEqual(got, wantShrink) {
				t.Fatalf("invalid scan shrink mismatch:\ngot:  %+v\nwant: %+v", got, wantShrink)
			}
		}
		return
	}

	baseCur := extractBaselineBytes(t, raw, "baseline")
	baseRef := extractBaselineBytes(t, raw, "baseBaseline")
	got := baseline.Compare(scan, baseCur, baseRef)
	if !reflect.DeepEqual(got, expected) {
		t.Fatalf("comparison mismatch:\ngot:  %+v\nwant: %+v", got, expected)
	}

	shrinkRaw, hasShrink := raw["shrink"]
	if !hasShrink {
		return
	}
	if baseCur == nil {
		t.Fatal("shrink expectation requires a baseline")
	}
	checkShrinkCase(t, scan, baseCur, shrinkRaw)
}

func checkShrinkCase(t *testing.T, scan baseline.ValidScan, baseCur, shrinkRaw json.RawMessage) {
	t.Helper()
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(shrinkRaw, &fields); err != nil {
		t.Fatalf("parse shrink object: %v", err)
	}
	text, comp := baseline.Shrink(scan, baseCur)
	if _, hasVerdict := fields["verdict"]; hasVerdict {
		var want baseline.Comparison
		if err := json.Unmarshal(shrinkRaw, &want); err != nil {
			t.Fatalf("parse expected shrink comparison: %v", err)
		}
		if comp == nil || !reflect.DeepEqual(*comp, want) {
			t.Fatalf("shrink refusal mismatch:\ngot:  %+v\nwant: %+v", comp, want)
		}
		return
	}
	if comp != nil {
		t.Fatalf("unexpected shrink refusal: %+v", *comp)
	}
	wantText := indentJSON(t, fields["baseline"])
	if !bytes.Equal(text, wantText) {
		t.Fatalf("shrink output mismatch:\ngot:\n%s\nwant:\n%s", string(text), string(wantText))
	}
	// Idempotence: shrinking the shrunk output must produce identical bytes.
	again, compAgain := baseline.Shrink(scan, text)
	if compAgain != nil || !bytes.Equal(again, text) {
		t.Fatalf("shrink is not idempotent:\ngot:\n%s\ncomp: %+v", string(again), compAgain)
	}
}

func extractBaselineBytes(t *testing.T, raw map[string]json.RawMessage, field string) []byte {
	t.Helper()
	if textRaw, ok := raw[field+"Text"]; ok {
		var s string
		if err := json.Unmarshal(textRaw, &s); err != nil {
			t.Fatalf("parse %sText: %v", field, err)
		}
		return []byte(s)
	}
	val, ok := raw[field]
	if !ok {
		t.Fatalf("case missing %s or %sText", field, field)
	}
	if string(bytes.TrimSpace(val)) == "null" {
		return nil
	}
	return indentJSON(t, val)
}

func indentJSON(t *testing.T, raw json.RawMessage) []byte {
	t.Helper()
	var buf bytes.Buffer
	if err := json.Indent(&buf, raw, "", "  "); err != nil {
		t.Fatalf("indent JSON: %v", err)
	}
	buf.WriteByte('\n')
	return buf.Bytes()
}

func TestReadAtBaseAndJudge(t *testing.T) {
	dir := t.TempDir()
	runGit(t, dir, "init", "-q", "-b", "main")
	baselineDir := filepath.Join(dir, ".baselines")
	if err := os.MkdirAll(baselineDir, 0o750); err != nil {
		t.Fatal(err)
	}
	baselineFile := filepath.Join(baselineDir, "test.json")
	initial := "{\n  \"entries\": [\n    {\n      \"key\": \"k1\",\n      \"allowance\": 2,\n      \"reason\": \"legacy allowance\"\n    }\n  ]\n}\n"
	if err := os.WriteFile(baselineFile, []byte(initial), 0o600); err != nil {
		t.Fatal(err)
	}
	runGit(t, dir, "add", ".")
	runGit(t, dir, "commit", "-q", "-m", "base")
	runGit(t, dir, "update-ref", "refs/remotes/origin/main", "HEAD")

	// Measure drops from 2 -> 1: stale fails (exit 1), --shrink lowers allowance and passes (exit 0).
	scan, diags := baseline.ValidateScan(baseline.ScanResult{
		Inputs:   5,
		Coverage: baseline.CoverageFull,
		Records:  []baseline.ScanRecord{{Key: "k1", Measure: 1}},
	})
	if len(diags) != 0 {
		t.Fatalf("unexpected scan diagnostics: %+v", diags)
	}

	var stdout, stderr bytes.Buffer
	code := baseline.Judge(scan, baseline.JudgeOptions{
		Cwd:          dir,
		BaselinePath: baselineFile,
		Env:          map[string]string{},
		Stdout:       &stdout,
		Stderr:       &stderr,
	})
	if code != baseline.ExitFindings || !strings.Contains(stdout.String(), "below its allowance") {
		t.Fatalf("expected stale exit 1, got code=%d stdout=%q stderr=%q", code, stdout.String(), stderr.String())
	}

	stdout.Reset()
	stderr.Reset()
	code = baseline.Judge(scan, baseline.JudgeOptions{
		Cwd:          dir,
		BaselinePath: baselineFile,
		Shrink:       true,
		Env:          map[string]string{},
		Stdout:       &stdout,
		Stderr:       &stderr,
	})
	if code != baseline.ExitPass || !strings.Contains(stdout.String(), "Shrank .baselines/test.json") {
		t.Fatalf("expected shrink exit 0, got code=%d stdout=%q stderr=%q", code, stdout.String(), stderr.String())
	}
	updated, err := os.ReadFile(baselineFile) // #nosec G304 -- Test reads temp baseline file created above.
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(updated), `"allowance": 1`) {
		t.Fatalf("expected lowered allowance in %s", string(updated))
	}
}

func runGit(t *testing.T, dir string, args ...string) {
	t.Helper()
	cmd := exec.Command("git", args...) // #nosec G204 -- Test helper invokes git with fixed arguments.
	cmd.Dir = dir
	cmd.Env = []string{
		"PATH=" + os.Getenv("PATH"),
		"GIT_AUTHOR_NAME=Test",
		"GIT_AUTHOR_EMAIL=test@example.com",
		"GIT_COMMITTER_NAME=Test",
		"GIT_COMMITTER_EMAIL=test@example.com",
		"GIT_CONFIG_NOSYSTEM=1",
		"GIT_CONFIG_GLOBAL=/dev/null",
	}
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("git %v failed: %v\n%s", args, err, string(out))
	}
}
