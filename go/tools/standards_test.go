package tools

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

type standardsCase struct {
	Name      string   `json:"name"`
	Standards string   `json:"standards"`
	Projects  []string `json:"projects"`
	Ignore    []string `json:"ignore"`
	Error     string   `json:"error"`
	Rule      string   `json:"rule"`
}

// TestStandardsCorpus runs the corpus the npm wrapper's tests also run, so both accept and reject
// the same standards.json files and render the same structure-lint config.
func TestStandardsCorpus(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("testdata", "standards-corpus.json"))
	if err != nil {
		t.Fatal(err)
	}
	var corpus struct {
		Cases []standardsCase `json:"cases"`
	}
	if err := json.Unmarshal(raw, &corpus); err != nil {
		t.Fatal(err)
	}
	if len(corpus.Cases) == 0 {
		t.Fatal("corpus has no cases")
	}
	for _, tc := range corpus.Cases {
		t.Run(tc.Name, func(t *testing.T) {
			got, err := corpusStructureConfig(tc.Standards)
			if tc.Error == "" {
				want := tc.config()
				if err != nil || got != want {
					t.Fatalf("want config %q, got %q (err %v)", want, got, err)
				}
				return
			}
			if err == nil || !strings.Contains(err.Error(), tc.Error) {
				t.Fatalf("want error containing %q, got %v", tc.Error, err)
			}
		})
	}
}

// config is the structure-lint config an accepted case renders.
func (tc standardsCase) config() string {
	ignore := "ignore = " + tomlList(tc.Ignore) + "\n" + tc.Rule
	if tc.Projects == nil {
		return ignore
	}
	return "projects = " + tomlList(tc.Projects) + "\n" + ignore
}

func corpusStructureConfig(text string) (string, error) {
	standards, err := ParseStandards("/repo/standards.json", []byte(text))
	if err != nil {
		return "", err
	}
	return StructureConfig(standards, nil)
}

func TestInactiveNeedsTheDirectoryItselfUnderAnExcludedSubtree(t *testing.T) {
	for _, tc := range []struct {
		subtree, dir string
		want         bool
	}{
		{"tests/fixtures", "tests/fixtures/a", true},
		{"tests/fixtures", "tests/fixtures", true},
		{"**/fixtures", "pkg/fixtures/case", true},
		{"packages/*/assets", "packages/app/assets", true},
		{"packages/*/assets", "packages/team/app/assets", false},
		{"*", ".", false},
		{"*", "one", true},
		{"src", "src2/x", false},
		{"legacy ", "legacy", false},
		{"legacy/**", "legacy", true},
	} {
		if got := inactive([]string{tc.subtree}, tc.dir); got != tc.want {
			t.Errorf("%s/** against %s: got %v, want %v", tc.subtree, tc.dir, got, tc.want)
		}
	}
}
