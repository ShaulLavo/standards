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

func TestReadAtBaseIndependentOfWorkingTree(t *testing.T) {
	outer := t.TempDir()
	dir := filepath.Join(outer, "repo")
	if err := os.MkdirAll(filepath.Join(dir, ".baselines"), 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(dir, "sub", ".baselines"), 0o750); err != nil {
		t.Fatal(err)
	}
	runGit(t, dir, "init", "-q", "-b", "main")
	initial := "{\n  \"entries\": [\n    {\n      \"key\": \"k1\",\n      \"allowance\": 1,\n      \"reason\": \"base entry\"\n    }\n  ]\n}\n"
	subInitial := "{\n  \"entries\": [\n    {\n      \"key\": \"sub-k1\",\n      \"allowance\": 1,\n      \"reason\": \"sub base entry\"\n    }\n  ]\n}\n"
	baselineFile := filepath.Join(dir, ".baselines", "gates.json")
	subBaselineFile := filepath.Join(dir, "sub", ".baselines", "gates.json")
	if err := os.WriteFile(baselineFile, []byte(initial), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(subBaselineFile, []byte(subInitial), 0o600); err != nil {
		t.Fatal(err)
	}
	runGit(t, dir, "add", ".")
	runGit(t, dir, "commit", "-q", "-m", "base")
	runGit(t, dir, "update-ref", "refs/remotes/origin/main", "HEAD")

	// Symlinked repo root resolves via both relative and absolute paths even when the file is missing.
	linkRepo := filepath.Join(outer, "repo-link")
	if err := os.Symlink(dir, linkRepo); err != nil {
		t.Fatal(err)
	}

	// 1. Working-tree file deleted.
	if err := os.Remove(baselineFile); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name string
		cwd  string
		file string
		want string
	}{
		{"relative missing file", dir, ".baselines/gates.json", initial},
		{"absolute missing file", dir, baselineFile, initial},
		{"symlinked cwd relative missing file", linkRepo, ".baselines/gates.json", initial},
		{"symlinked absolute path from real cwd", dir, filepath.Join(linkRepo, ".baselines", "gates.json"), initial},
		{"subdirectory relative", filepath.Join(dir, "sub"), ".baselines/gates.json", subInitial},
	} {
		got, err := baseline.ReadAtBase(tc.cwd, tc.file, map[string]string{})
		if err != nil {
			t.Fatalf("%s: unexpected error: %v", tc.name, err)
		}
		if string(got) != tc.want {
			t.Fatalf("%s: got %q, want %q", tc.name, string(got), tc.want)
		}
	}

	// 2. Entire parent directory deleted, then replaced with a regular file (ENOTDIR).
	if err := os.RemoveAll(filepath.Join(dir, ".baselines")); err != nil {
		t.Fatal(err)
	}
	got, err := baseline.ReadAtBase(dir, ".baselines/gates.json", map[string]string{})
	if err != nil || string(got) != initial {
		t.Fatalf("missing parent dir: got (%q, %v), want %q", string(got), err, initial)
	}
	if err := os.WriteFile(filepath.Join(dir, ".baselines"), []byte("not a dir"), 0o600); err != nil {
		t.Fatal(err)
	}
	for _, file := range []string{".baselines/gates.json", baselineFile, filepath.Join(linkRepo, ".baselines", "gates.json")} {
		got, err = baseline.ReadAtBase(dir, file, map[string]string{})
		if err != nil || string(got) != initial {
			t.Fatalf("file-replacing-dir (%s): got (%q, %v), want %q", file, string(got), err, initial)
		}
	}

	// 3. Paths outside the repository fail closed.
	for _, outside := range []string{"../outside.json", filepath.Join(outer, "outside.json"), "."} {
		if _, err := baseline.ReadAtBase(dir, outside, map[string]string{}); err == nil {
			t.Fatalf("expected error for outside path %q", outside)
		}
	}
}

func TestReadAtBaseSymlinksAndLoops(t *testing.T) {
	outer := t.TempDir()
	dir := filepath.Join(outer, "repo")
	if err := os.MkdirAll(filepath.Join(dir, ".baselines"), 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(dir, "actual"), 0o750); err != nil {
		t.Fatal(err)
	}
	runGit(t, dir, "init", "-q", "-b", "main")
	oldBlob := "{\n  \"entries\": [\n    {\n      \"key\": \"old\",\n      \"allowance\": 1,\n      \"reason\": \"old baseline\"\n    }\n  ]\n}\n"
	actualBlob := "{\n  \"entries\": [\n    {\n      \"key\": \"actual\",\n      \"allowance\": 1,\n      \"reason\": \"actual baseline\"\n    }\n  ]\n}\n"
	if err := os.WriteFile(filepath.Join(dir, ".baselines", "gates.json"), []byte(oldBlob), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "actual", "gates.json"), []byte(actualBlob), 0o600); err != nil {
		t.Fatal(err)
	}
	runGit(t, dir, "add", ".")
	runGit(t, dir, "commit", "-q", "-m", "base")
	runGit(t, dir, "update-ref", "refs/remotes/origin/main", "HEAD")

	linkRepo := filepath.Join(outer, "repo-link")
	if err := os.Symlink(dir, linkRepo); err != nil {
		t.Fatal(err)
	}

	// 1. Live in-repo symlink (.baselines -> actual) resolves consistently to actual/gates.json
	// across relative, real-root absolute, symlinked-root absolute, and subdirectory cwd spellings.
	if err := os.RemoveAll(filepath.Join(dir, ".baselines")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(dir, "actual"), filepath.Join(dir, ".baselines")); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name string
		cwd  string
		file string
	}{
		{"real root relative", dir, ".baselines/gates.json"},
		{"real root absolute", dir, filepath.Join(dir, ".baselines", "gates.json")},
		{"link root relative", linkRepo, ".baselines/gates.json"},
		{"link root absolute from real cwd", dir, filepath.Join(linkRepo, ".baselines", "gates.json")},
		{"symlinked subdirectory cwd", filepath.Join(dir, ".baselines"), "gates.json"},
	} {
		got, err := baseline.ReadAtBase(tc.cwd, tc.file, map[string]string{})
		if err != nil {
			t.Fatalf("%s: unexpected error: %v", tc.name, err)
		}
		if string(got) != actualBlob {
			t.Fatalf("%s: got %q, want actual blob %q", tc.name, string(got), actualBlob)
		}
	}

	// 2. Dangling symlink on the baseline file falls back to the parent directory and reads the committed path.
	if err := os.Remove(filepath.Join(dir, ".baselines")); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(dir, ".baselines"), 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(outer, "does-not-exist.json"), filepath.Join(dir, ".baselines", "gates.json")); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name string
		cwd  string
		file string
	}{
		{"dangling real root", dir, ".baselines/gates.json"},
		{"dangling link root", dir, filepath.Join(linkRepo, ".baselines", "gates.json")},
	} {
		got, err := baseline.ReadAtBase(tc.cwd, tc.file, map[string]string{})
		if err != nil || string(got) != oldBlob {
			t.Fatalf("%s: got (%q, %v), want old blob %q", tc.name, string(got), err, oldBlob)
		}
	}

	// 3. Self-referential symlink loop fails closed across both real-root and link-root spellings.
	if err := os.RemoveAll(filepath.Join(dir, ".baselines")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(".baselines", filepath.Join(dir, ".baselines")); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name string
		cwd  string
		file string
	}{
		{"loop real root relative", dir, ".baselines/gates.json"},
		{"loop real root absolute", dir, filepath.Join(dir, ".baselines", "gates.json")},
		{"loop link root absolute", dir, filepath.Join(linkRepo, ".baselines", "gates.json")},
	} {
		if _, err := baseline.ReadAtBase(tc.cwd, tc.file, map[string]string{}); err == nil {
			t.Fatalf("%s: expected error for symlink loop", tc.name)
		}
	}
}

func TestReadAtBaseDotDotAfterSymlink(t *testing.T) {
	outer := t.TempDir()
	dir := filepath.Join(outer, "repo")
	if err := os.MkdirAll(filepath.Join(dir, "actual", "sub"), 0o750); err != nil {
		t.Fatal(err)
	}
	runGit(t, dir, "init", "-q", "-b", "main")
	rootBlob := "{\n  \"entries\": [\n    {\n      \"key\": \"root\",\n      \"allowance\": 1,\n      \"reason\": \"root baseline\"\n    }\n  ]\n}\n"
	actualBlob := "{\n  \"entries\": [\n    {\n      \"key\": \"actual\",\n      \"allowance\": 1,\n      \"reason\": \"actual baseline\"\n    }\n  ]\n}\n"
	if err := os.WriteFile(filepath.Join(dir, "gates.json"), []byte(rootBlob), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "actual", "gates.json"), []byte(actualBlob), 0o600); err != nil {
		t.Fatal(err)
	}
	runGit(t, dir, "add", ".")
	runGit(t, dir, "commit", "-q", "-m", "base")
	runGit(t, dir, "update-ref", "refs/remotes/origin/main", "HEAD")

	linkDir := filepath.Join(dir, "link")
	if err := os.Symlink(filepath.Join(dir, "actual", "sub"), linkDir); err != nil {
		t.Fatal(err)
	}

	rawAbs := linkDir + string(filepath.Separator) + ".." + string(filepath.Separator) + "gates.json"
	linkParentCwd := linkDir + string(filepath.Separator) + ".."
	for _, tc := range []struct {
		name string
		cwd  string
		file string
	}{
		{"live relative from symlink", linkDir, "../gates.json"},
		{"live relative from target", filepath.Join(dir, "actual", "sub"), "../gates.json"},
		{"live absolute with dotdot after symlink", dir, rawAbs},
		{"live cwd with dotdot after symlink", linkParentCwd, "gates.json"},
	} {
		got, err := baseline.ReadAtBase(tc.cwd, tc.file, map[string]string{})
		if err != nil || string(got) != actualBlob {
			t.Fatalf("%s: got (%q, %v), want actual blob %q", tc.name, string(got), err, actualBlob)
		}
	}

	// Same path order holds even when actual/gates.json is deleted in the working tree.
	if err := os.Remove(filepath.Join(dir, "actual", "gates.json")); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name string
		cwd  string
		file string
	}{
		{"missing relative from symlink", linkDir, "../gates.json"},
		{"missing absolute with dotdot after symlink", dir, rawAbs},
		{"missing cwd with dotdot after symlink", linkParentCwd, "gates.json"},
	} {
		got, err := baseline.ReadAtBase(tc.cwd, tc.file, map[string]string{})
		if err != nil || string(got) != actualBlob {
			t.Fatalf("%s: got (%q, %v), want actual blob %q", tc.name, string(got), err, actualBlob)
		}
	}
}

func TestReadAtBaseOriginHeadDefaultBranch(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	if err := os.MkdirAll(filepath.Join(dir, ".baselines"), 0o750); err != nil {
		t.Fatal(err)
	}
	runGit(t, dir, "init", "-q", "-b", "master")

	masterBlob := "{\n  \"entries\": [\n    {\n      \"key\": \"master\",\n      \"allowance\": 1,\n      \"reason\": \"master\"\n    }\n  ]\n}\n"
	mainBlob := "{\n  \"entries\": [\n    {\n      \"key\": \"main\",\n      \"allowance\": 1,\n      \"reason\": \"main\"\n    }\n  ]\n}\n"
	nbspBlob := "{\n  \"entries\": [\n    {\n      \"key\": \"nbsp\",\n      \"allowance\": 1,\n      \"reason\": \"nbsp\"\n    }\n  ]\n}\n"
	baselineFile := filepath.Join(dir, ".baselines", "gates.json")
	if err := os.WriteFile(baselineFile, []byte(masterBlob), 0o600); err != nil {
		t.Fatal(err)
	}
	runGit(t, dir, "add", ".")
	runGit(t, dir, "commit", "-q", "-m", "master base")
	runGit(t, dir, "update-ref", "refs/remotes/origin/master", "HEAD")
	runGit(t, dir, "update-ref", "refs/remotes/origin/release/v1", "HEAD")
	runGit(t, dir, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/master")

	// On stale-main, origin/master yields masterBlob while origin/main yields mainBlob.
	runGit(t, dir, "checkout", "-q", "-b", "stale-main")
	if err := os.WriteFile(baselineFile, []byte(mainBlob), 0o600); err != nil {
		t.Fatal(err)
	}
	runGit(t, dir, "add", ".")
	runGit(t, dir, "commit", "-q", "-m", "stale main")
	runGit(t, dir, "update-ref", "refs/remotes/origin/main", "HEAD")

	got, err := baseline.ReadAtBase(dir, ".baselines/gates.json", map[string]string{})
	if err != nil || string(got) != masterBlob {
		t.Fatalf("origin/HEAD master precedence: got (%q, %v), want %q", string(got), err, masterBlob)
	}

	// Dangling origin/HEAD falls back to origin/main even if a tag shares the full ref spelling.
	runGit(t, dir, "update-ref", "refs/tags/refs/remotes/origin/unfetched", "refs/remotes/origin/master")
	runGit(t, dir, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/unfetched")
	got, err = baseline.ReadAtBase(dir, ".baselines/gates.json", map[string]string{})
	if err != nil || string(got) != mainBlob {
		t.Fatalf("dangling origin/HEAD with colliding tag: got (%q, %v), want %q", string(got), err, mainBlob)
	}

	// Valid tracking ref names with trailing non-ASCII whitespace (U+00A0, U+0085) are not trimmed.
	if err := os.WriteFile(baselineFile, []byte(nbspBlob), 0o600); err != nil {
		t.Fatal(err)
	}
	runGit(t, dir, "add", ".")
	runGit(t, dir, "commit", "-q", "-m", "nbsp ref")
	for _, suffix := range []string{"\u00a0", "\u0085"} {
		refName := "refs/remotes/origin/release/v1" + suffix
		runGit(t, dir, "update-ref", refName, "HEAD")
		runGit(t, dir, "symbolic-ref", "refs/remotes/origin/HEAD", refName)
		got, err = baseline.ReadAtBase(dir, ".baselines/gates.json", map[string]string{})
		if err != nil || string(got) != nbspBlob {
			t.Fatalf("unicode suffix %q: got (%q, %v), want %q", suffix, string(got), err, nbspBlob)
		}
	}

	// Tracking refs containing Git-valid non-UTF-8 bytes (0xff) resolve without falling back to origin/main.
	rawRef := string([]byte("refs/remotes/origin/raw-\xff"))
	runGit(t, dir, "update-ref", rawRef, "refs/remotes/origin/master")
	runGit(t, dir, "symbolic-ref", "refs/remotes/origin/HEAD", rawRef)
	got, err = baseline.ReadAtBase(dir, ".baselines/gates.json", map[string]string{})
	if err != nil || string(got) != masterBlob {
		t.Fatalf("non-utf8 ref: got (%q, %v), want %q", string(got), err, masterBlob)
	}

	// Unrelated history error cites origin/master, and uses origin/HEAD without a lossy branch name for non-UTF-8 refs.
	runGit(t, dir, "checkout", "-q", "--orphan", "orphan-branch")
	runGit(t, dir, "add", ".")
	runGit(t, dir, "commit", "-q", "-m", "orphan")
	runGit(t, dir, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/master")
	_, err = baseline.ReadAtBase(dir, ".baselines/gates.json", map[string]string{})
	if err == nil || !strings.Contains(err.Error(), "HEAD and origin/master share no fetched history") {
		t.Fatalf("orphan error: got %v, want origin/master message", err)
	}
	// A valid branch starting with U+FEFF (UTF-8 BOM) preserves the BOM in the advice.
	bomRef := "refs/remotes/origin/\ufeffmaster"
	runGit(t, dir, "update-ref", bomRef, "refs/remotes/origin/master")
	runGit(t, dir, "symbolic-ref", "refs/remotes/origin/HEAD", bomRef)
	_, err = baseline.ReadAtBase(dir, ".baselines/gates.json", map[string]string{})
	wantBOMErr := "HEAD and origin/\ufeffmaster share no fetched history, so the comparison base is unknown. Run: git fetch --unshallow origin \ufeffmaster"
	if err == nil || err.Error() != wantBOMErr {
		t.Fatalf("bom orphan error: got %v, want %q", err, wantBOMErr)
	}
	runGit(t, dir, "symbolic-ref", "refs/remotes/origin/HEAD", rawRef)
	_, err = baseline.ReadAtBase(dir, ".baselines/gates.json", map[string]string{})
	wantNonUTF8Err := "HEAD and origin/HEAD share no fetched history, so the comparison base is unknown. Run: git fetch --unshallow origin"
	if err == nil || err.Error() != wantNonUTF8Err {
		t.Fatalf("non-utf8 orphan error: got %v, want %q", err, wantNonUTF8Err)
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
