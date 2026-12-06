package baseline

import (
	"bytes"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
)

const (
	// ExitPass means zero findings and a valid scan and baseline.
	ExitPass = 0
	// ExitFindings means policy or finding violations were found.
	ExitFindings = 1
	// ExitError means invalid scan, malformed baseline, or operational failure.
	ExitError = 2
)

// JudgeOptions configures end-to-end baseline judgement against disk and Git history.
type JudgeOptions struct {
	Cwd          string
	BaselinePath string
	Shrink       bool
	Env          map[string]string
	Details      map[string]string
	Stdout       io.Writer
	Stderr       io.Writer
}

// Judge validates a scan, reads the baseline and comparison base, compares them,
// optionally rewrites the baseline atomically when Shrink is set, and returns exit 0, 1, or 2.
func Judge(scan ValidScan, opts JudgeOptions) int {
	stdout := opts.Stdout
	if stdout == nil {
		stdout = os.Stdout
	}
	stderr := opts.Stderr
	if stderr == nil {
		stderr = os.Stderr
	}
	cwd := opts.Cwd
	if cwd == "" {
		cwd = "."
	}
	env := opts.Env
	if env == nil {
		env = EnvironMap()
	}

	var current []byte
	var display string
	if opts.BaselinePath != "" {
		display = relativeDisplay(cwd, opts.BaselinePath)
		var err error
		current, err = readOptionalBaseline(opts.BaselinePath, display)
		if err != nil {
			_, _ = fmt.Fprintln(stderr, err)
			return ExitError
		}
	}

	effective := current
	if opts.Shrink && current != nil {
		shrunk, invalidComp := Shrink(scan, current)
		if invalidComp != nil {
			_, _ = fmt.Fprintln(stderr, formatInvalid(display, invalidComp.Diagnostics))
			return ExitError
		}
		effective = shrunk
	}

	var base []byte
	if effective != nil {
		var err error
		base, err = ReadAtBase(cwd, opts.BaselinePath, env)
		if err != nil {
			_, _ = fmt.Fprintln(stderr, err)
			return ExitError
		}
	}

	result := Compare(scan, effective, base)
	if result.Verdict == VerdictInvalid {
		_, _ = fmt.Fprintln(stderr, formatInvalid(display, result.Diagnostics))
		return ExitError
	}
	if effective != nil && !bytes.Equal(effective, current) {
		if err := replaceFileAtomically(opts.BaselinePath, effective, display); err != nil {
			_, _ = fmt.Fprintln(stderr, err)
			return ExitError
		}
		_, _ = fmt.Fprintf(stdout, "Shrank %s.\n", display)
	}

	for _, diag := range result.Diagnostics {
		_, _ = fmt.Fprintln(stdout, renderDiagnostic(diag, opts.Details))
	}
	allowed := countAllowed(scan, result.Diagnostics)
	if effective != nil && allowed > 0 {
		_, _ = fmt.Fprintf(stdout, "%d allowed by %s\n", allowed, display)
	}
	if result.Verdict == VerdictFindings {
		return ExitFindings
	}
	return ExitPass
}

func readOptionalBaseline(path, display string) ([]byte, error) {
	data, err := os.ReadFile(path) // #nosec G304 -- Explicit caller-selected baseline path.
	if err == nil {
		return data, nil
	}
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	return nil, fmt.Errorf("cannot read %s: %w", display, err)
}

func replaceFileAtomically(path string, content []byte, display string) error {
	partial := fmt.Sprintf("%s.%d.partial", path, os.Getpid())
	if err := os.WriteFile(partial, content, 0o600); err != nil {
		return fmt.Errorf("cannot write %s: %w", display, err)
	}
	if err := os.Rename(partial, path); err != nil {
		_ = os.Remove(partial)
		return fmt.Errorf("cannot write %s: %w", display, err)
	}
	return nil
}

func relativeDisplay(cwd, path string) string {
	rel, err := filepath.Rel(cwd, path)
	if err != nil || rel == "" {
		return path
	}
	return filepath.ToSlash(rel)
}

func formatInvalid(display string, diags []Diagnostic) string {
	lines := make([]string, len(diags))
	for i, d := range diags {
		lines[i] = d.Message
	}
	return fmt.Sprintf("cannot compare with %s:\n%s", display, strings.Join(lines, "\n"))
}

func renderDiagnostic(diag Diagnostic, details map[string]string) string {
	if diag.Code != "unlisted" && diag.Code != "over-allowance" {
		return diag.Message
	}
	detail, ok := details[diag.Key]
	if !ok || detail == "" {
		return diag.Message
	}
	return diag.Message + "\n" + detail
}

func countAllowed(scan ValidScan, diags []Diagnostic) int {
	problems := 0
	for _, d := range diags {
		if d.Code == "unlisted" || d.Code == "over-allowance" {
			problems++
		}
	}
	allowed := len(scan.records) - problems
	if allowed < 0 {
		return 0
	}
	return allowed
}
