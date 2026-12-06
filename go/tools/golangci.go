// Package tools pins, verifies, and executes Go static-analysis tools owned by standards.
package tools

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"time"
)

const (
	// GolangciLintVersion is the exact pinned golangci-lint version owned by this module.
	GolangciLintVersion = "2.14.0"

	maxArchiveBytes = 128 << 20
	maxBinaryBytes  = 128 << 20
)

// NativeTool matches the JSON shape emitted by `standards tools --json`.
type NativeTool struct {
	Name     string `json:"name"`
	Version  string `json:"version"`
	Platform string `json:"platform"`
	URL      string `json:"url"`
	Bin      string `json:"bin"`
	SHA256   string `json:"sha256"`
}

// Manifest is the top-level JSON envelope for `checkgate tools --json`.
type Manifest struct {
	Tools []NativeTool `json:"tools"`
}

type archiveSpec struct {
	platform string
	goos     string
	goarch   string
	sha256   string
}

// From golangci/golangci-lint v2.14.0 golangci-lint-2.14.0-checksums.txt.
var golangciArchives = []archiveSpec{
	{
		platform: "linux-x64",
		goos:     "linux",
		goarch:   "amd64",
		sha256:   "ab90aeb7b066f92a33415b638a50fe5344bbb75a0d32ad30cc248d88f81032ab",
	},
	{
		platform: "linux-arm64",
		goos:     "linux",
		goarch:   "arm64",
		sha256:   "ee7ec5f3453d15ddf106fae5a4d6c71737712348a979d1fe9cd52ec7ea299bae",
	},
	{
		platform: "darwin-x64",
		goos:     "darwin",
		goarch:   "amd64",
		sha256:   "a5667c1c3536be1740133213e1e822bfb8f0d98ea12903174d6d5f635e4ed68d",
	},
	{
		platform: "darwin-arm64",
		goos:     "darwin",
		goarch:   "arm64",
		sha256:   "5ef5f36a7147e91dc58ef9ef4d11bb7bad5ead0c76eb6c01327a73c641d1dcc3",
	},
}

// NativeTools returns all pinned Go native-tool archives.
func NativeTools() []NativeTool {
	tools := make([]NativeTool, 0, len(golangciArchives))
	for _, spec := range golangciArchives {
		prefix := fmt.Sprintf("golangci-lint-%s-%s-%s", GolangciLintVersion, spec.goos, spec.goarch)
		tools = append(tools, NativeTool{
			Name:     "golangci-lint",
			Version:  GolangciLintVersion,
			Platform: spec.platform,
			URL:      fmt.Sprintf("https://github.com/golangci/golangci-lint/releases/download/v%s/%s.tar.gz", GolangciLintVersion, prefix),
			Bin:      prefix + "/golangci-lint",
			SHA256:   spec.sha256,
		})
	}
	return tools
}

// ManifestJSON renders `checkgate tools --json` output.
func ManifestJSON() ([]byte, error) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	enc.SetIndent("", "  ")
	if err := enc.Encode(Manifest{Tools: NativeTools()}); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

// ToolForHost returns the pinned golangci-lint archive for the current OS/arch.
func ToolForHost() (NativeTool, error) {
	return ToolForPlatform(runtime.GOOS, runtime.GOARCH)
}

// ToolForPlatform returns the pinned golangci-lint archive for a GOOS/GOARCH pair.
func ToolForPlatform(goos, goarch string) (NativeTool, error) {
	arch := goarch
	if arch == "amd64" {
		arch = "x64"
	}
	platform := goos + "-" + arch
	for _, tool := range NativeTools() {
		if tool.Platform == platform {
			return tool, nil
		}
	}
	return NativeTool{}, fmt.Errorf("unsupported platform %s/%s for golangci-lint %s", goos, goarch, GolangciLintVersion)
}

var versionPattern = regexp.MustCompile(`version\s+v?` + regexp.QuoteMeta(GolangciLintVersion) + `(?:\s|$)`)

// VerifyBinaryVersion verifies that bin reports exact golangci-lint version GolangciLintVersion.
func VerifyBinaryVersion(bin string) error {
	cmd := exec.CommandContext(context.Background(), bin, "version") // #nosec G204 G702 -- Verifying pinned golangci-lint binary version.
	out, err := cmd.CombinedOutput()
	if err != nil {
		return fmt.Errorf("cannot run %s version: %w (%s)", bin, err, strings.TrimSpace(string(out)))
	}
	text := strings.TrimSpace(string(out))
	if !versionPattern.MatchString(text) {
		return fmt.Errorf("golangci-lint version mismatch at %s: got %q, want version %s", bin, text, GolangciLintVersion)
	}
	return nil
}

// ResolveGolangciLint locates or downloads the pinned golangci-lint binary and verifies its version.
// If GOLANGCI_LINT_BIN is set, only that binary is accepted and a version mismatch fails closed.
func ResolveGolangciLint(cacheRoot string) (string, error) {
	if explicit := strings.TrimSpace(os.Getenv("GOLANGCI_LINT_BIN")); explicit != "" {
		if err := VerifyBinaryVersion(explicit); err != nil {
			return "", err
		}
		return explicit, nil
	}
	if onPath, err := exec.LookPath("golangci-lint"); err == nil {
		if VerifyBinaryVersion(onPath) == nil {
			return onPath, nil
		}
	}
	tool, err := ToolForHost()
	if err != nil {
		return "", err
	}
	return EnsureCachedTool(tool, cacheRoot)
}

// DefaultCacheRoot returns $XDG_CACHE_HOME/standards or ~/.cache/standards.
func DefaultCacheRoot() (string, error) {
	if xdg := strings.TrimSpace(os.Getenv("XDG_CACHE_HOME")); xdg != "" {
		return filepath.Join(xdg, "standards"), nil
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return "", fmt.Errorf("cannot determine home directory for tool cache: %w", err)
	}
	return filepath.Join(home, ".cache", "standards"), nil
}

// EnsureCachedTool verifies or downloads a pinned archive and extracts its binary safely.
func EnsureCachedTool(tool NativeTool, cacheRoot string) (string, error) {
	if cacheRoot == "" {
		var err error
		cacheRoot, err = DefaultCacheRoot()
		if err != nil {
			return "", err
		}
	}
	dir := filepath.Join(cacheRoot, fmt.Sprintf("%s-%s-%s", tool.Name, tool.Version, tool.Platform))
	archivePath := filepath.Join(dir, tool.Name+".tar.gz")
	binPath := filepath.Join(dir, tool.Name)

	if _, err := os.Stat(archivePath); err == nil {
		if err := verifyFileSHA256(archivePath, tool.SHA256); err != nil {
			return "", fmt.Errorf("cached archive %s failed digest check: %w", archivePath, err)
		}
		if _, binErr := os.Stat(binPath); binErr == nil {
			if VerifyBinaryVersion(binPath) == nil {
				return binPath, nil
			}
		}
		return extractAndVerifyBinary(archivePath, tool.Bin, binPath)
	}

	if err := os.MkdirAll(dir, 0o750); err != nil {
		return "", fmt.Errorf("cannot create tool cache %s: %w", dir, err)
	}
	if err := downloadVerified(tool.URL, archivePath, tool.SHA256); err != nil {
		return "", err
	}
	return extractAndVerifyBinary(archivePath, tool.Bin, binPath)
}

func extractAndVerifyBinary(archivePath, targetEntry, binPath string) (string, error) {
	if err := extractBinary(archivePath, targetEntry, binPath); err != nil {
		return "", err
	}
	if err := VerifyBinaryVersion(binPath); err != nil {
		return "", err
	}
	return binPath, nil
}

func downloadVerified(url, destPath, wantSHA string) error {
	if !strings.HasPrefix(url, "https://") {
		return fmt.Errorf("refusing non-HTTPS tool download URL %q", url)
	}
	client := &http.Client{Timeout: 2 * time.Minute}
	req, err := http.NewRequestWithContext(context.Background(), http.MethodGet, url, nil)
	if err != nil {
		return fmt.Errorf("create request for %s: %w", url, err)
	}
	resp, err := client.Do(req) // #nosec G107 G704 -- URL is pinned in NativeTools.
	if err != nil {
		return fmt.Errorf("download %s: %w", url, err)
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("download %s returned HTTP %d", url, resp.StatusCode)
	}
	tmp := fmt.Sprintf("%s.%d.partial", destPath, os.Getpid())
	file, err := os.OpenFile(tmp, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600) // #nosec G304 -- Cache destination inside standards cache dir.
	if err != nil {
		return err
	}
	hasher := sha256.New()
	limited := io.LimitReader(resp.Body, maxArchiveBytes+1)
	written, copyErr := io.Copy(io.MultiWriter(file, hasher), limited)
	closeErr := file.Close()
	if copyErr != nil {
		_ = os.Remove(tmp)
		return fmt.Errorf("write %s: %w", destPath, copyErr)
	}
	if closeErr != nil {
		_ = os.Remove(tmp)
		return closeErr
	}
	if written > maxArchiveBytes {
		_ = os.Remove(tmp)
		return fmt.Errorf("archive %s exceeded %d bytes", url, maxArchiveBytes)
	}
	gotSHA := hex.EncodeToString(hasher.Sum(nil))
	if !strings.EqualFold(gotSHA, wantSHA) {
		_ = os.Remove(tmp)
		return fmt.Errorf("SHA-256 mismatch for %s: got %s, want %s", url, gotSHA, wantSHA)
	}
	if err := os.Rename(tmp, destPath); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}

func verifyFileSHA256(path, wantSHA string) error {
	file, err := os.Open(path) // #nosec G304 -- Standards cache file.
	if err != nil {
		return err
	}
	defer func() { _ = file.Close() }()
	hasher := sha256.New()
	if _, err := io.Copy(hasher, file); err != nil {
		return err
	}
	got := hex.EncodeToString(hasher.Sum(nil))
	if !strings.EqualFold(got, wantSHA) {
		return fmt.Errorf("got %s, want %s", got, wantSHA)
	}
	return nil
}

func extractBinary(archivePath, targetEntry, destBin string) error {
	file, err := os.Open(archivePath) // #nosec G304 -- Verified standards cache archive.
	if err != nil {
		return err
	}
	defer func() { _ = file.Close() }()
	gz, err := gzip.NewReader(file)
	if err != nil {
		return fmt.Errorf("gunzip %s: %w", archivePath, err)
	}
	defer func() { _ = gz.Close() }()
	tr := tar.NewReader(gz)
	for {
		hdr, err := tr.Next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return fmt.Errorf("read tar %s: %w", archivePath, err)
		}
		clean := strings.TrimPrefix(filepath.ToSlash(filepath.Clean(hdr.Name)), "./")
		if clean != targetEntry {
			continue
		}
		if hdr.Typeflag != tar.TypeReg {
			return fmt.Errorf("archive entry %q is not a regular file", targetEntry)
		}
		return writeExtractedBinary(tr, destBin)
	}
	return fmt.Errorf("archive %s did not contain %q", archivePath, targetEntry)
}

func writeExtractedBinary(src io.Reader, destBin string) error {
	tmp := fmt.Sprintf("%s.%d.partial", destBin, os.Getpid())
	out, err := os.OpenFile(tmp, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o755) // #nosec G304 G302 -- Extracted executable in cache dir.
	if err != nil {
		return err
	}
	written, copyErr := io.Copy(out, io.LimitReader(src, maxBinaryBytes+1))
	closeErr := out.Close()
	if copyErr != nil {
		_ = os.Remove(tmp)
		return copyErr
	}
	if closeErr != nil {
		_ = os.Remove(tmp)
		return closeErr
	}
	if written > maxBinaryBytes {
		_ = os.Remove(tmp)
		return fmt.Errorf("extracted binary exceeded %d bytes", maxBinaryBytes)
	}
	if err := os.Rename(tmp, destBin); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}

var rejectedFlags = []string{
	"-c",
	"--config",
	"--no-config",
	"--default",
	"-D",
	"--disable",
	"--disable-all",
	"-E",
	"--enable",
	"--enable-only",
	"--fast-only",
	"--max-issues-per-linter",
	"--max-same-issues",
	"--issues-exit-code",
}

// RejectOverridingArgs rejects golangci-lint arguments that would bypass or relax enforced config.
func RejectOverridingArgs(args []string) error {
	for i := 0; i < len(args); i++ {
		arg := args[i]
		if arg == "--" {
			return nil
		}
		for _, blocked := range rejectedFlags {
			if arg == blocked || strings.HasPrefix(arg, blocked+"=") {
				return fmt.Errorf("rejected argument %q: linter settings belong in .golangci.yml", arg)
			}
		}
		if arg == "--tests=false" || (arg == "--tests" && i+1 < len(args) && args[i+1] == "false") {
			return fmt.Errorf("rejected argument %q: test files stay linted", arg)
		}
	}
	return nil
}

// GolangciSelection holds package patterns, build tags, and any caller JSON output path parsed from args.
type GolangciSelection struct {
	Packages   []string
	BuildTags  []string
	JSONOutput string
}

var valueFlags = map[string]bool{
	"--build-tags":               true,
	"--color":                    true,
	"--concurrency":              true,
	"--cpu-profile-path":         true,
	"--mem-profile-path":         true,
	"--new-from-merge-base":      true,
	"--new-from-patch":           true,
	"--new-from-rev":             true,
	"--output.checkstyle.path":   true,
	"--output.code-climate.path": true,
	"--output.html.path":         true,
	"--output.json.path":         true,
	"--output.junit-xml.path":    true,
	"--output.sarif.path":        true,
	"--output.tab.path":          true,
	"--output.teamcity.path":     true,
	"--output.text.path":         true,
	"--path-mode":                true,
	"--path-prefix":              true,
	"--timeout":                  true,
	"--trace-path":               true,
	"-j":                         true,
}

// ParseGolangciSelection extracts package patterns, --build-tags, and --output.json.path from passthrough args.
func ParseGolangciSelection(args []string) GolangciSelection {
	var sel GolangciSelection
	afterDash := false
	for i := 0; i < len(args); i++ {
		arg := args[i]
		if afterDash {
			sel.Packages = append(sel.Packages, arg)
			continue
		}
		if arg == "--" {
			afterDash = true
			continue
		}
		if strings.HasPrefix(arg, "--build-tags=") {
			sel.BuildTags = appendBuildTags(sel.BuildTags, strings.TrimPrefix(arg, "--build-tags="))
			continue
		}
		if arg == "--build-tags" && i+1 < len(args) {
			sel.BuildTags = appendBuildTags(sel.BuildTags, args[i+1])
			i++
			continue
		}
		if strings.HasPrefix(arg, "--output.json.path=") {
			sel.JSONOutput = strings.TrimPrefix(arg, "--output.json.path=")
			continue
		}
		if arg == "--output.json.path" && i+1 < len(args) {
			sel.JSONOutput = args[i+1]
			i++
			continue
		}
		if valueFlags[arg] && i+1 < len(args) {
			i++
			continue
		}
		if !strings.HasPrefix(arg, "-") {
			sel.Packages = append(sel.Packages, arg)
		}
	}
	return sel
}

func appendBuildTags(existing []string, raw string) []string {
	for _, part := range strings.Split(raw, ",") {
		if trimmed := strings.TrimSpace(part); trimmed != "" {
			existing = append(existing, trimmed)
		}
	}
	return existing
}

// VerifyConfig checks that .golangci.yml exists and passes `golangci-lint config verify`.
func VerifyConfig(bin, cwd, configPath string) error {
	info, err := os.Lstat(configPath)
	if err != nil {
		return fmt.Errorf("missing %s: %w", configPath, err)
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
		return fmt.Errorf("%s must be a regular file", configPath)
	}
	cmd := exec.CommandContext(context.Background(), bin, "config", "verify", "-c", configPath) // #nosec G204 G702 -- Verified pinned golangci-lint binary.
	cmd.Dir = cwd
	out, err := cmd.CombinedOutput()
	if err != nil {
		return fmt.Errorf("golangci-lint config verify failed for %s:\n%s", configPath, strings.TrimSpace(string(out)))
	}
	return nil
}

// CountGoInputs counts Go source/cgo/test files matched by patterns and build tags via `go list`.
func CountGoInputs(cwd string, patterns, buildTags []string) (int, error) {
	if len(patterns) == 0 {
		patterns = []string{"./..."}
	}
	args := []string{"list"}
	if len(buildTags) > 0 {
		args = append(args, "-tags="+strings.Join(buildTags, ","))
	}
	args = append(args, "-f", "{{len .GoFiles}} {{len .CgoFiles}} {{len .TestGoFiles}} {{len .XTestGoFiles}}")
	args = append(args, patterns...)
	cmd := exec.CommandContext(context.Background(), "go", args...) // #nosec G204 G702 -- Fixed go binary checking package inputs.
	cmd.Dir = cwd
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		return 0, fmt.Errorf("go list %s failed: %s", strings.Join(patterns, " "), strings.TrimSpace(stderr.String()))
	}
	total := 0
	for _, line := range strings.Split(strings.TrimSpace(stdout.String()), "\n") {
		if line == "" {
			continue
		}
		var a, b, c, d int
		if _, err := fmt.Sscanf(line, "%d %d %d %d", &a, &b, &c, &d); err != nil {
			return 0, fmt.Errorf("unexpected go list output %q: %w", line, err)
		}
		total += a + b + c + d
	}
	if total == 0 {
		return 0, fmt.Errorf("go list matched zero Go source files for %s", strings.Join(patterns, " "))
	}
	return total, nil
}

// VerifyGolangciReport validates the JSON report written by golangci-lint v2 on an exit-0 run.
func VerifyGolangciReport(raw []byte) error {
	var envelope struct {
		Issues *[]json.RawMessage `json:"Issues"`
		Report *struct {
			Linters []struct {
				Name    string `json:"Name"`
				Enabled bool   `json:"Enabled"`
			} `json:"Linters"`
		} `json:"Report"`
	}
	if err := json.Unmarshal(raw, &envelope); err != nil {
		return fmt.Errorf("malformed golangci-lint JSON report: %w", err)
	}
	if envelope.Issues == nil || envelope.Report == nil {
		return errors.New("golangci-lint JSON report is missing Issues or Report")
	}
	if len(*envelope.Issues) > 0 {
		return fmt.Errorf("golangci-lint exited 0 with %d reported issues", len(*envelope.Issues))
	}
	for _, linter := range envelope.Report.Linters {
		if linter.Enabled {
			return nil
		}
	}
	return errors.New("golangci-lint JSON report lists zero enabled linters")
}
