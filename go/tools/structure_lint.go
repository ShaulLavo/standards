package tools

import (
	"bytes"
	"context"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"

	"github.com/ShaulLavo/standards/go/baseline"
)

//go:embed structure-lint.json
var structureLintManifestRaw []byte

var structureLintPlatforms = []string{
	"linux-x64",
	"linux-arm64",
	"darwin-x64",
	"darwin-arm64",
}

type structureLintManifest struct {
	Version  string            `json:"version"`
	Archives map[string]string `json:"archives"`
}

const maxSafeJSONInt = 9007199254740991

// StructureLintVersion returns the pinned structure-lint version from go/tools/structure-lint.json.
func StructureLintVersion() string {
	return loadStructureLintManifest().Version
}

// StructureLintTools returns all pinned structure-lint platform archives from the single manifest.
func StructureLintTools() []NativeTool {
	manifest := loadStructureLintManifest()
	tools := make([]NativeTool, 0, len(structureLintPlatforms))
	for _, platform := range structureLintPlatforms {
		sha, ok := manifest.Archives[platform]
		if !ok || len(sha) != 64 {
			panic(fmt.Sprintf("invalid structure-lint manifest entry for %s", platform))
		}
		tools = append(tools, NativeTool{
			Name:     "structure-lint",
			Version:  manifest.Version,
			Platform: platform,
			URL: fmt.Sprintf(
				"https://github.com/ShaulLavo/standards/releases/download/structure-lint-v%s/structure-lint_%s_%s.tar.gz",
				manifest.Version,
				manifest.Version,
				platform,
			),
			Bin:    "structure-lint",
			SHA256: sha,
		})
	}
	return tools
}

// StructureLintToolForHost returns the pinned structure-lint archive for the current OS/arch.
func StructureLintToolForHost() (NativeTool, error) {
	return StructureLintToolForPlatform(runtime.GOOS, runtime.GOARCH)
}

// StructureLintToolForPlatform returns the pinned structure-lint archive for a GOOS/GOARCH pair.
func StructureLintToolForPlatform(goos, goarch string) (NativeTool, error) {
	platform := normalizePlatform(goos, goarch)
	for _, tool := range StructureLintTools() {
		if tool.Platform == platform {
			return tool, nil
		}
	}
	return NativeTool{}, fmt.Errorf("unsupported platform %s/%s for structure-lint %s", goos, goarch, StructureLintVersion())
}

// EnsureVerifiedArchive verifies or downloads the pinned archive into the cache directory and
// returns its path. It never returns an unverified or extracted binary path.
func EnsureVerifiedArchive(tool NativeTool, cacheRoot string) (string, error) {
	if cacheRoot == "" {
		var err error
		cacheRoot, err = DefaultCacheRoot()
		if err != nil {
			return "", err
		}
	}
	archiveName := path.Base(tool.URL)
	if archiveName == "" || archiveName == "." || archiveName == "/" {
		return "", fmt.Errorf("invalid archive URL %q for %s", tool.URL, tool.Name)
	}
	archivePath := filepath.Join(cacheRoot, archiveName)
	if _, err := os.Stat(archivePath); err == nil {
		if err := verifyFileSHA256(archivePath, tool.SHA256); err != nil {
			return "", fmt.Errorf("cached archive %s failed digest check: %w", archivePath, err)
		}
		return archivePath, nil
	} else if !errors.Is(err, os.ErrNotExist) {
		return "", fmt.Errorf("cannot stat cached archive %s: %w", archivePath, err)
	}
	if err := os.MkdirAll(cacheRoot, 0o750); err != nil {
		return "", fmt.Errorf("cannot create tool cache %s: %w", cacheRoot, err)
	}
	if err := downloadVerified(tool.URL, archivePath, tool.SHA256); err != nil {
		return "", err
	}
	return archivePath, nil
}

// ExtractFreshBinary extracts tool.Bin from a SHA-256-verified archive into a caller-owned
// temporary directory so every execution runs a freshly extracted binary bound to the digest.
func ExtractFreshBinary(archivePath string, tool NativeTool, tempDir string) (string, error) {
	if err := verifyFileSHA256(archivePath, tool.SHA256); err != nil {
		return "", fmt.Errorf("archive %s failed digest check before extraction: %w", archivePath, err)
	}
	destBin := filepath.Join(tempDir, filepath.Base(tool.Bin))
	if err := extractBinary(archivePath, tool.Bin, destBin); err != nil {
		return "", err
	}
	return destBin, nil
}

// StructureScanResult holds the validated baseline scan and rendered finding details.
type StructureScanResult struct {
	Scan     baseline.ValidScan
	Details  map[string]string
	Findings int
}

// RunStructureLint executes a freshly extracted structure-lint binary in managed mode for lang over
// dir, with the managed config file whose paths are relative to configRoot, and validates its
// strict Schema v2 JSON output.
func RunStructureLint(ctx context.Context, bin, dir, lang, config, configRoot string) (StructureScanResult, error) {
	args := []string{dir, "--managed", "--lang", lang, "--json", "--config", config, "--config-root", configRoot}
	cmd := exec.CommandContext(ctx, bin, args...) // #nosec G204 G702 -- Freshly extracted binary from SHA-256-verified pinned archive.
	cmd.Dir = dir
	var outBuf, errBuf bytes.Buffer
	cmd.Stdout = &outBuf
	cmd.Stderr = &errBuf
	runErr := cmd.Run()
	exitCode := 0
	if runErr != nil {
		var exitErr *exec.ExitError
		if !errors.As(runErr, &exitErr) {
			return StructureScanResult{}, fmt.Errorf("cannot run structure-lint: %w", runErr)
		}
		exitCode = exitErr.ExitCode()
	}
	return ParseStructureLintReport(exitCode, outBuf.Bytes(), errBuf.Bytes(), lang)
}

// ParseStructureLintReport enforces the strict Schema v2 report boundary before baseline judgment.
func ParseStructureLintReport(exitCode int, stdout, stderr []byte, expectedLang string) (StructureScanResult, error) {
	if expectedLang == "" {
		return StructureScanResult{}, errors.New("structure-lint requires an explicit language")
	}
	if exitCode != 0 && exitCode != 1 {
		combined := strings.TrimSpace(string(stdout) + "\n" + string(stderr))
		return StructureScanResult{}, fmt.Errorf("structure-lint failed with exit code %d:\n%s", exitCode, combined)
	}
	report, err := decodeStrictJSONObject(stdout)
	if err != nil {
		return StructureScanResult{}, err
	}
	files, rawFindings, err := validateStructureEnvelope(report, expectedLang)
	if err != nil {
		return StructureScanResult{}, err
	}
	records, details, err := parseStructureFindings(rawFindings, expectedLang)
	if err != nil {
		return StructureScanResult{}, err
	}
	if err := checkAgreeingExit(exitCode, len(records)); err != nil {
		return StructureScanResult{}, err
	}
	validScan, diags := baseline.ValidateScan(baseline.ScanResult{
		Inputs:   files,
		Coverage: baseline.CoverageFull,
		Records:  records,
	})
	if len(diags) > 0 {
		return StructureScanResult{}, fmt.Errorf("invalid structure-lint scan: %s", diags[0].Message)
	}
	return StructureScanResult{
		Scan:     validScan,
		Details:  details,
		Findings: len(records),
	}, nil
}

func decodeStrictJSONObject(raw []byte) (map[string]any, error) {
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	var value any
	if err := dec.Decode(&value); err != nil {
		return nil, fmt.Errorf("structure-lint printed a truncated or malformed JSON report: %w", err)
	}
	var trailing any
	if err := dec.Decode(&trailing); !errors.Is(err, io.EOF) {
		return nil, errors.New("structure-lint printed trailing data after its JSON report")
	}
	obj, ok := value.(map[string]any)
	if !ok {
		return nil, errors.New("structure-lint printed a truncated or malformed JSON report: expected a JSON object")
	}
	return obj, nil
}

func validateStructureEnvelope(report map[string]any, expectedLang string) (int, []any, error) {
	schemaVer, ok := exactNonNegIntField(report, "schema_version")
	if !ok || schemaVer != 2 {
		return 0, nil, fmt.Errorf("structure-lint reported schema_version %v, expected 2", report["schema_version"])
	}
	complete, ok := report["complete"].(bool)
	if !ok || !complete {
		return 0, nil, errors.New("structure-lint reported an incomplete scan (complete !== true)")
	}
	unresolved, ok := exactNonNegIntField(report, "unresolved_internal")
	if !ok || unresolved != 0 {
		return 0, nil, fmt.Errorf("structure-lint reported invalid or non-zero unresolved_internal (%v)", report["unresolved_internal"])
	}
	files, ok := exactPositiveIntField(report, "files")
	if !ok {
		return 0, nil, fmt.Errorf("structure-lint reported an invalid scanned file count (%v)", report["files"])
	}
	if err := validateStructureLanguages(report["languages"], expectedLang, files); err != nil {
		return 0, nil, err
	}
	findings, ok := report["findings"].([]any)
	if !ok {
		return 0, nil, errors.New(`structure-lint printed a JSON report without a non-null "findings" list`)
	}
	return files, findings, nil
}

func validateStructureLanguages(raw any, expectedLang string, expectedFiles int) error {
	langs, ok := raw.(map[string]any)
	if !ok {
		return errors.New(`structure-lint printed a JSON report without a "languages" map`)
	}
	if len(langs) != 1 {
		return fmt.Errorf("structure-lint reported %d languages, expected only %q", len(langs), expectedLang)
	}
	rawCount, exists := langs[expectedLang]
	if !exists {
		return fmt.Errorf("structure-lint report is missing requested language %q", expectedLang)
	}
	count, ok := exactPositiveInt(rawCount)
	if !ok || count != expectedFiles {
		return fmt.Errorf("structure-lint language %q file count %v does not match report.files %d", expectedLang, rawCount, expectedFiles)
	}
	return nil
}

func parseStructureFindings(rawFindings []any, expectedLang string) ([]baseline.ScanRecord, map[string]string, error) {
	records := make([]baseline.ScanRecord, 0, len(rawFindings))
	details := make(map[string]string, len(rawFindings))
	for _, rawItem := range rawFindings {
		finding, err := decodeStructureFinding(rawItem, expectedLang)
		if err != nil {
			return nil, nil, err
		}
		recordKey := finding.rule + " " + finding.key
		records = append(records, baseline.ScanRecord{
			Key:     recordKey,
			Measure: finding.measure,
		})
		details[recordKey] = renderStructureFinding(finding)
	}
	return records, details, nil
}

type validatedFinding struct {
	rule    string
	key     string
	measure int
	title   string
	at      string
	notes   []string
	body    []string
}

func decodeStructureFinding(rawItem any, expectedLang string) (validatedFinding, error) {
	obj, ok := rawItem.(map[string]any)
	if !ok {
		return validatedFinding{}, errors.New("structure-lint printed a malformed finding object")
	}
	rule, okRule := nonBlankStringField(obj, "rule")
	lang, okLang := nonBlankStringField(obj, "language")
	key, okKey := nonBlankStringField(obj, "key")
	_, okUnit := nonBlankStringField(obj, "unit")
	title, okTitle := nonBlankStringField(obj, "title")
	at, okAt := nonBlankStringField(obj, "at")
	measure, okMeasure := exactPositiveIntField(obj, "measure")
	notes, okNotes := optionalStringSliceField(obj, "notes")
	body, okBody := optionalStringSliceField(obj, "body")
	if !okRule || !okLang || !okKey || !okUnit || !okTitle || !okAt || !okMeasure || !okNotes || !okBody {
		return validatedFinding{}, errors.New("structure-lint printed a finding missing a valid rule, language, key, measure, unit, title, or location")
	}
	if lang != expectedLang {
		return validatedFinding{}, fmt.Errorf("structure-lint reported finding for out-of-scope language %q (expected %q)", lang, expectedLang)
	}
	return validatedFinding{
		rule:    rule,
		key:     key,
		measure: measure,
		title:   title,
		at:      at,
		notes:   notes,
		body:    body,
	}, nil
}

func renderStructureFinding(f validatedFinding) string {
	var b strings.Builder
	b.WriteString("  ")
	b.WriteString(f.title)
	b.WriteString(" at ")
	b.WriteString(f.at)
	for _, note := range f.notes {
		b.WriteString("\n  note: ")
		b.WriteString(note)
	}
	for _, line := range f.body {
		b.WriteString("\n  ")
		b.WriteString(line)
	}
	return b.String()
}

func checkAgreeingExit(exitCode, findings int) error {
	if exitCode == 0 && findings > 0 {
		return fmt.Errorf("structure-lint exited 0 but reported %d findings", findings)
	}
	if exitCode == 1 && findings == 0 {
		return errors.New("structure-lint exited 1 but reported 0 findings")
	}
	return nil
}

func nonBlankStringField(obj map[string]any, name string) (string, bool) {
	raw, exists := obj[name]
	if !exists {
		return "", false
	}
	s, ok := raw.(string)
	if !ok || strings.TrimSpace(s) == "" {
		return "", false
	}
	return s, true
}

func optionalStringSliceField(obj map[string]any, name string) ([]string, bool) {
	raw, exists := obj[name]
	if !exists {
		return nil, true
	}
	items, ok := raw.([]any)
	if !ok {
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

func exactNonNegIntField(obj map[string]any, name string) (int, bool) {
	raw, exists := obj[name]
	if !exists {
		return 0, false
	}
	return exactNonNegInt(raw)
}

func exactPositiveIntField(obj map[string]any, name string) (int, bool) {
	raw, exists := obj[name]
	if !exists {
		return 0, false
	}
	return exactPositiveInt(raw)
}

func exactNonNegInt(raw any) (int, bool) {
	n, ok := raw.(json.Number)
	if !ok {
		return 0, false
	}
	v, err := strconv.ParseInt(n.String(), 10, 64)
	if err != nil || v < 0 || v > maxSafeJSONInt {
		return 0, false
	}
	return int(v), true
}

func exactPositiveInt(raw any) (int, bool) {
	v, ok := exactNonNegInt(raw)
	if !ok || v <= 0 {
		return 0, false
	}
	return v, true
}

func loadStructureLintManifest() structureLintManifest {
	var manifest structureLintManifest
	if err := json.Unmarshal(structureLintManifestRaw, &manifest); err != nil {
		panic(fmt.Sprintf("invalid embedded structure-lint.json: %v", err))
	}
	if strings.TrimSpace(manifest.Version) == "" {
		panic("embedded structure-lint.json missing version")
	}
	return manifest
}

func normalizePlatform(goos, goarch string) string {
	arch := goarch
	if arch == "amd64" {
		arch = "x64"
	}
	return goos + "-" + arch
}
