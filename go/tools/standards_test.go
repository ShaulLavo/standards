package tools

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

type standardsCase struct {
	Name      string  `json:"name"`
	Standards string  `json:"standards"`
	Structure *string `json:"structure"`
	Error     string  `json:"error"`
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
			if tc.Structure != nil {
				if err != nil || got != *tc.Structure {
					t.Fatalf("want config %q, got %q (err %v)", *tc.Structure, got, err)
				}
				return
			}
			if err == nil || !strings.Contains(err.Error(), tc.Error) {
				t.Fatalf("want error containing %q, got %v", tc.Error, err)
			}
		})
	}
}

func corpusStructureConfig(text string) (string, error) {
	standards, err := ParseStandards("/repo/standards.json", []byte(text))
	if err != nil {
		return "", err
	}
	return StructureConfig(standards)
}

func TestMatchSegmentsReadsDoubleStarAsAnyDepth(t *testing.T) {
	for _, tc := range []struct {
		glob, path string
		want       bool
	}{
		{"tests/fixtures/**", "tests/fixtures/a/.p/x.ts", true},
		{"**/fixtures/**", "fixtures/.p/x.ts", true},
		{"packages/*/assets/**", "packages/app/assets/.p/x.ts", true},
		{"packages/*/assets/**", "packages/team/app/assets/.p/x.ts", false},
		{"src/*/**", "src.p/x.ts", false},
	} {
		if got := matchesAny([]string{tc.glob}, tc.path); got != tc.want {
			t.Errorf("%s against %s: got %v, want %v", tc.glob, tc.path, got, tc.want)
		}
	}
}
