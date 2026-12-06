// Command checkgate runs the shared Go baseline comparison, pinned tool manifest, and golangci-lint gate.
package main

import (
	"bytes"
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"

	"github.com/ShaulLavo/standards/go/baseline"
	"github.com/ShaulLavo/standards/go/tools"
)

func main() {
	os.Exit(run(os.Args[1:], os.Stdin, os.Stdout, os.Stderr))
}

func run(args []string, stdin io.Reader, stdout, stderr io.Writer) int {
	if len(args) == 0 || args[0] == "-h" || args[0] == "--help" {
		printUsage(stdout)
		if len(args) == 0 {
			return baseline.ExitError
		}
		return baseline.ExitPass
	}
	switch args[0] {
	case "tools":
		return runTools(args[1:], stdout, stderr)
	case "compare":
		return runCompare(args[1:], stdin, stdout, stderr)
	case "golangci":
		return runGolangci(args[1:], stdout, stderr)
	default:
		_, _ = fmt.Fprintf(stderr, "checkgate: unknown subcommand %q\n", args[0])
		printUsage(stderr)
		return baseline.ExitError
	}
}

func printUsage(w io.Writer) {
	_, _ = fmt.Fprintln(w, "usage: checkgate <tools|compare|golangci> [flags]")
	_, _ = fmt.Fprintln(w, "  checkgate tools [--json]")
	_, _ = fmt.Fprintln(w, "  checkgate compare [--baseline <path>] [--scan <path|->] [--shrink] [--cwd <dir>]")
	_, _ = fmt.Fprintln(w, "  checkgate golangci [--cwd <dir>] [packages/flags...]")
}

func runTools(args []string, stdout, stderr io.Writer) int {
	jsonMode := false
	for _, arg := range args {
		if arg == "--json" {
			jsonMode = true
			continue
		}
		_, _ = fmt.Fprintf(stderr, "checkgate tools: rejected argument %q (only --json is accepted)\n", arg)
		return baseline.ExitError
	}
	if jsonMode {
		raw, err := tools.ManifestJSON()
		if err != nil {
			_, _ = fmt.Fprintf(stderr, "checkgate tools: %v\n", err)
			return baseline.ExitError
		}
		_, _ = stdout.Write(raw)
		return baseline.ExitPass
	}
	for _, tool := range tools.NativeTools() {
		_, _ = fmt.Fprintf(stdout, "%s %s %s sha256:%s\n", tool.Name, tool.Version, tool.Platform, tool.SHA256)
	}
	return baseline.ExitPass
}

func runCompare(args []string, stdin io.Reader, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("compare", flag.ContinueOnError)
	fs.SetOutput(stderr)
	baselinePath := fs.String("baseline", "", "path to baseline JSON file (omit for zero mode)")
	scanPath := fs.String("scan", "-", "path to producer scan JSON, or '-' for stdin")
	shrink := fs.Bool("shrink", false, "delete gone entries and lower stale allowances")
	cwd := fs.String("cwd", ".", "working directory for Git comparison base")
	if err := fs.Parse(args); err != nil {
		return baseline.ExitError
	}
	if fs.NArg() != 0 {
		_, _ = fmt.Fprintf(stderr, "checkgate compare: unexpected positional arguments: %s\n", strings.Join(fs.Args(), " "))
		return baseline.ExitError
	}
	absCwd, err := filepath.Abs(*cwd)
	if err != nil {
		_, _ = fmt.Fprintf(stderr, "checkgate compare: %v\n", err)
		return baseline.ExitError
	}
	resolvedScan := *scanPath
	if resolvedScan != "" && resolvedScan != "-" && !filepath.IsAbs(resolvedScan) {
		resolvedScan = filepath.Join(absCwd, resolvedScan)
	}
	rawScan, err := readScanInput(resolvedScan, stdin)
	if err != nil {
		_, _ = fmt.Fprintf(stderr, "checkgate compare: %v\n", err)
		return baseline.ExitError
	}
	scan, invalidDiags := baseline.ValidateScanJSON(rawScan)
	if len(invalidDiags) > 0 {
		for _, d := range invalidDiags {
			_, _ = fmt.Fprintln(stderr, d.Message)
		}
		if len(invalidDiags) == 1 && invalidDiags[0].Code == "zero-inputs" {
			return baseline.ExitFindings
		}
		return baseline.ExitError
	}
	resolvedBaseline := *baselinePath
	if resolvedBaseline != "" && !filepath.IsAbs(resolvedBaseline) {
		resolvedBaseline = filepath.Join(absCwd, resolvedBaseline)
	}
	return baseline.Judge(scan, baseline.JudgeOptions{
		Cwd:          absCwd,
		BaselinePath: resolvedBaseline,
		Shrink:       *shrink,
		Stdout:       stdout,
		Stderr:       stderr,
	})
}

func readScanInput(path string, stdin io.Reader) ([]byte, error) {
	if path == "" || path == "-" {
		return io.ReadAll(stdin)
	}
	return os.ReadFile(path) // #nosec G304 -- Explicit operator-selected scan JSON file.
}

func runGolangci(args []string, stdout, stderr io.Writer) int {
	cwd, extraArgs, err := parseGolangciArgs(args)
	if err != nil {
		_, _ = fmt.Fprintf(stderr, "checkgate golangci: %v\n", err)
		return baseline.ExitError
	}
	if err := tools.RejectOverridingArgs(extraArgs); err != nil {
		_, _ = fmt.Fprintf(stderr, "checkgate golangci: %v\n", err)
		return baseline.ExitError
	}
	absCwd, err := filepath.Abs(cwd)
	if err != nil {
		_, _ = fmt.Fprintf(stderr, "checkgate golangci: %v\n", err)
		return baseline.ExitError
	}
	configPath := filepath.Join(absCwd, ".golangci.yml")
	bin, err := tools.ResolveGolangciLint("")
	if err != nil {
		_, _ = fmt.Fprintf(stderr, "checkgate golangci: %v\n", err)
		return baseline.ExitError
	}
	if err := tools.VerifyConfig(bin, absCwd, configPath); err != nil {
		_, _ = fmt.Fprintf(stderr, "checkgate golangci: %v\n", err)
		return baseline.ExitError
	}
	sel := tools.ParseGolangciSelection(extraArgs)
	count, err := tools.CountGoInputs(absCwd, sel.Packages, sel.BuildTags)
	if err != nil {
		_, _ = fmt.Fprintf(stderr, "checkgate golangci: %v\n", err)
		return baseline.ExitError
	}
	reportFile, cleanupReport, err := prepareJSONReportPath(absCwd, sel.JSONOutput)
	if err != nil {
		_, _ = fmt.Fprintf(stderr, "checkgate golangci: %v\n", err)
		return baseline.ExitError
	}
	defer cleanupReport()
	runArgs := []string{"run", "-c", configPath}
	if sel.JSONOutput == "" {
		runArgs = append(runArgs, "--output.text.path=stdout", "--output.json.path="+reportFile)
	}
	runArgs = append(runArgs, extraArgs...)
	if len(sel.Packages) == 0 {
		runArgs = append(runArgs, "./...")
	}
	cmd := exec.CommandContext(context.Background(), bin, runArgs...) // #nosec G204 G702 -- Verified pinned golangci-lint binary.
	cmd.Dir = absCwd
	var outBuf bytes.Buffer
	cmd.Stdout = &outBuf
	cmd.Stderr = &outBuf
	runErr := cmd.Run()
	if outBuf.Len() > 0 {
		_, _ = stdout.Write(outBuf.Bytes())
	}
	if runErr == nil {
		if err := verifyCompletionReport(reportFile, outBuf.Bytes()); err != nil {
			_, _ = fmt.Fprintf(stderr, "checkgate golangci: %v\n", err)
			return baseline.ExitError
		}
		_, _ = fmt.Fprintf(stdout, "checkgate golangci: golangci-lint %s checked %d files, no findings.\n", tools.GolangciLintVersion, count)
		return baseline.ExitPass
	}
	var exitErr *exec.ExitError
	if errors.As(runErr, &exitErr) && exitErr.ExitCode() == 1 {
		return baseline.ExitFindings
	}
	_, _ = fmt.Fprintf(stderr, "checkgate golangci: analyzer failed: %v\n", runErr)
	return baseline.ExitError
}

func prepareJSONReportPath(absCwd, callerJSON string) (string, func(), error) {
	if callerJSON == "stdout" || callerJSON == "stderr" {
		return callerJSON, func() {}, nil
	}
	if callerJSON != "" {
		resolved := callerJSON
		if !filepath.IsAbs(resolved) {
			resolved = filepath.Join(absCwd, resolved)
		}
		return resolved, func() {}, nil
	}
	tmpDir, err := os.MkdirTemp("", "checkgate-golangci-*")
	if err != nil {
		return "", func() {}, fmt.Errorf("cannot create temporary report directory: %w", err)
	}
	return filepath.Join(tmpDir, "report.json"), func() { _ = os.RemoveAll(tmpDir) }, nil
}

func verifyCompletionReport(reportFile string, combinedOutput []byte) error {
	if reportFile == "stdout" || reportFile == "stderr" {
		return tools.VerifyGolangciReport(combinedOutput)
	}
	raw, err := os.ReadFile(reportFile) // #nosec G304 -- Report written by verified golangci-lint run.
	if err != nil {
		return fmt.Errorf("golangci-lint exited 0 without writing its completion report: %w", err)
	}
	return tools.VerifyGolangciReport(raw)
}

func parseGolangciArgs(args []string) (string, []string, error) {
	cwd := "."
	var passThrough []string
	for i := 0; i < len(args); i++ {
		arg := args[i]
		if arg == "--" {
			passThrough = append(passThrough, args[i+1:]...)
			break
		}
		if arg == "--cwd" {
			if i+1 >= len(args) {
				return "", nil, errors.New("--cwd requires a directory")
			}
			cwd = args[i+1]
			i++
			continue
		}
		if strings.HasPrefix(arg, "--cwd=") {
			cwd = strings.TrimPrefix(arg, "--cwd=")
			continue
		}
		passThrough = append(passThrough, arg)
	}
	return cwd, passThrough, nil
}
