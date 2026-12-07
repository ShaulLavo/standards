package baseline

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"unicode/utf8"
)

var commitIDPattern = regexp.MustCompile(`^(?:[0-9a-f]{40}|[0-9a-f]{64})$`)

const fetchPullRequestAdvice = "Check out the pull request's merge commit (actions/checkout's default) with fetch-depth: 2."

// ReadAtBase reads the baseline file as it existed at the comparison base, or nil when absent there.
// The base is resolved for the scanned tree and never silently falls back to HEAD:
//   - pull_request synthetic merge commit: its first parent;
//   - push: event.before, or HEAD^ for a newly created branch;
//   - otherwise: merge-base of HEAD and origin's default branch (origin/HEAD or origin/main).
func ReadAtBase(cwd, file string, env map[string]string) ([]byte, error) {
	realCwd, err := ResolveWorkingDir(cwd)
	if err != nil {
		return nil, err
	}
	top, ok, err := gitOutput(realCwd, []string{"rev-parse", "--show-toplevel"}, true)
	if err != nil {
		return nil, err
	}
	if !ok {
		return nil, fmt.Errorf("baseline mode needs a Git repository; %s is not in one", realCwd)
	}
	base, err := resolveBase(realCwd, env)
	if err != nil {
		return nil, err
	}
	realTop, err := filepath.EvalSymlinks(top)
	if err != nil {
		return nil, fmt.Errorf("cannot resolve repository root %s: %w", top, err)
	}
	rel, err := repoRelativePath(realTop, realCwd, file)
	if err != nil {
		return nil, err
	}
	relSlash := filepath.ToSlash(rel)
	listed, ok, err := gitOutput(realTop, []string{"ls-tree", "--full-tree", "--name-only", base, "--", relSlash}, true)
	if err != nil {
		return nil, err
	}
	if !ok {
		return nil, fmt.Errorf("cannot list %s at the comparison base %s", relSlash, base)
	}
	if listed == "" {
		return nil, nil
	}
	blob, ok, err := gitOutput(realTop, []string{"cat-file", "blob", base + ":" + relSlash}, false)
	if err != nil {
		return nil, err
	}
	if !ok {
		return nil, fmt.Errorf("cannot read %s at the comparison base %s", relSlash, base)
	}
	return []byte(blob), nil
}

// ResolveWorkingDir resolves cwd to its real directory path without lexically collapsing `..` before symlinks.
func ResolveWorkingDir(cwd string) (string, error) {
	raw := cwd
	if !filepath.IsAbs(raw) {
		wd, err := os.Getwd()
		if err != nil {
			return "", fmt.Errorf("cannot determine working directory: %w", err)
		}
		raw = JoinRawPath(wd, cwd)
	}
	real, err := filepath.EvalSymlinks(raw)
	if err != nil {
		return "", fmt.Errorf("cannot resolve working directory %s: %w", cwd, err)
	}
	return real, nil
}

// JoinRawPath combines baseDir and file while preserving `..` order after symlinks and Windows drive-relative semantics.
func JoinRawPath(baseDir, file string) string {
	if filepath.IsAbs(file) {
		return file
	}
	if vol := filepath.VolumeName(file); vol != "" {
		if strings.EqualFold(vol, filepath.VolumeName(baseDir)) {
			rest := file[len(vol):]
			if rest == "" {
				return baseDir
			}
			return baseDir + string(filepath.Separator) + rest
		}
		if abs, err := filepath.Abs(file); err == nil {
			return abs
		}
		return file
	}
	return baseDir + string(filepath.Separator) + file
}

func repoRelativePath(realTop, realCwd, file string) (string, error) {
	rawPath := JoinRawPath(realCwd, file)
	resolved, err := resolvePathAllowMissing(rawPath)
	if err != nil {
		return "", fmt.Errorf("cannot resolve baseline path %s: %w", file, err)
	}
	rel, err := filepath.Rel(realTop, resolved)
	if err != nil || rel == "." || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return "", fmt.Errorf("baseline path %s is outside repository root %s", file, realTop)
	}
	return rel, nil
}

func resolvePathAllowMissing(rawPath string) (string, error) {
	real, err := filepath.EvalSymlinks(rawPath)
	if err == nil {
		return real, nil
	}
	if !isMissingOrNotDir(err) {
		return "", fmt.Errorf("eval symlinks %s: %w", rawPath, err)
	}
	var tail []string
	cur := rawPath
	for {
		parent, base, ok := splitRawLast(cur)
		if !ok {
			return "", fmt.Errorf("no existing ancestor for %s", rawPath)
		}
		tail = append(tail, base)
		cur = parent
		real, err = filepath.EvalSymlinks(cur)
		if err == nil {
			return joinReversedTail(real, tail), nil
		}
		if !isMissingOrNotDir(err) {
			return "", fmt.Errorf("eval symlinks %s: %w", cur, err)
		}
	}
}

// splitRawLast peels off the last path element without lexically collapsing earlier `..` segments.
func splitRawLast(raw string) (string, string, bool) {
	vol := filepath.VolumeName(raw)
	rest := raw[len(vol):]
	for len(rest) > 1 && os.IsPathSeparator(rest[len(rest)-1]) {
		rest = rest[:len(rest)-1]
	}
	if rest == "" || (len(rest) == 1 && os.IsPathSeparator(rest[0])) {
		return "", "", false
	}
	sepIdx := -1
	for i := len(rest) - 1; i >= 0; i-- {
		if os.IsPathSeparator(rest[i]) {
			sepIdx = i
			break
		}
	}
	if sepIdx < 0 {
		return "", "", false
	}
	base := rest[sepIdx+1:]
	prefix := rest[:sepIdx]
	for len(prefix) > 1 && os.IsPathSeparator(prefix[len(prefix)-1]) {
		prefix = prefix[:len(prefix)-1]
	}
	if prefix == "" {
		prefix = string(filepath.Separator)
	}
	return vol + prefix, base, true
}

func joinReversedTail(base string, tail []string) string {
	parts := make([]string, 0, 1+len(tail))
	parts = append(parts, base)
	for i := len(tail) - 1; i >= 0; i-- {
		parts = append(parts, tail[i])
	}
	return filepath.Join(parts...)
}

// EnvironMap converts os.Environ() into a map for ReadAtBase.
func EnvironMap() map[string]string {
	raw := os.Environ()
	env := make(map[string]string, len(raw))
	for _, entry := range raw {
		key, value, ok := strings.Cut(entry, "=")
		if ok {
			env[key] = value
		}
	}
	return env
}

func resolveBase(cwd string, env map[string]string) (string, error) {
	head, ok, err := gitOutput(cwd, []string{"rev-parse", "--verify", "--quiet", "HEAD"}, true)
	if err != nil {
		return "", err
	}
	if !ok {
		return "", errors.New("baseline mode compares against Git history, and this repository has no commit yet")
	}
	if env["GITHUB_ACTIONS"] == "true" {
		switch env["GITHUB_EVENT_NAME"] {
		case "pull_request":
			return pullRequestBase(cwd, head, env)
		case "push":
			return pushBase(cwd, head, env)
		}
	}
	return localBase(cwd)
}

func pullRequestBase(cwd, head string, env map[string]string) (string, error) {
	merge, err := requireCommitID(env["GITHUB_SHA"], "GITHUB_SHA")
	if err != nil {
		return "", err
	}
	if head != merge {
		return "", fmt.Errorf("HEAD is %s, not the pull request's merge commit %s. %s", head, merge, fetchPullRequestAdvice)
	}
	payload, err := readEventPayload(env)
	if err != nil {
		return "", err
	}
	expected, err := requireCommitID(payload.PullRequest.Head.SHA, "the event's pull_request.head.sha")
	if err != nil {
		return "", err
	}
	line, ok, err := gitOutput(cwd, []string{"rev-list", "--parents", "-n", "1", "HEAD"}, true)
	if err != nil {
		return "", err
	}
	fields := strings.Fields(line)
	if !ok || len(fields) != 3 || fields[2] != expected {
		return "", fmt.Errorf("HEAD %s is not a fetched merge of the pull request's head %s. %s", head, expected, fetchPullRequestAdvice)
	}
	return fields[1], nil
}

func pushBase(cwd, head string, env map[string]string) (string, error) {
	after, err := requireCommitID(env["GITHUB_SHA"], "GITHUB_SHA")
	if err != nil {
		return "", err
	}
	if head != after {
		return "", fmt.Errorf("HEAD is %s, not the pushed commit %s. Check out GITHUB_SHA", head, after)
	}
	payload, err := readEventPayload(env)
	if err != nil {
		return "", err
	}
	before, err := requireCommitID(payload.Before, "the push event's before")
	if err != nil {
		return "", err
	}
	if isAllZeros(before) {
		return newBranchBase(cwd)
	}
	if before == head {
		return "", fmt.Errorf("the push event's before is HEAD itself (%s), so the comparison base is unknown", head)
	}
	_, isAncestor, err := gitOutput(cwd, []string{"merge-base", "--is-ancestor", before, "HEAD"}, true)
	if err != nil {
		return "", err
	}
	if isAncestor {
		return before, nil
	}
	return "", fmt.Errorf(
		"the push's previous commit %s is not a fetched ancestor of HEAD. Fetch it and the pushed history: git fetch --no-tags origin %s && git fetch --no-tags --unshallow origin. A force push has no comparison base; push new commits instead",
		before, before,
	)
}

func newBranchBase(cwd string) (string, error) {
	parent, ok, err := gitOutput(cwd, []string{"rev-parse", "--verify", "--quiet", "HEAD^"}, true)
	if err != nil {
		return "", err
	}
	if !ok {
		return "", errors.New("this push created a branch, so the comparison base is HEAD^, which is not fetched. Check out with fetch-depth: 2")
	}
	return parent, nil
}

type localDefaultRef struct {
	commit      string
	label       string
	fetchAdvice string
}

func resolveLocalDefaultRef(cwd string) (localDefaultRef, bool, error) {
	originHead, ok, err := resolveOriginHead(cwd)
	if err != nil || ok {
		return originHead, ok, err
	}
	mainCommit, hasMain, err := gitOutput(cwd, []string{"show-ref", "--verify", "--hash", "--", "refs/remotes/origin/main"}, true)
	if err != nil || !hasMain {
		return localDefaultRef{}, false, err
	}
	return localDefaultRef{
		commit:      mainCommit,
		label:       "origin/main",
		fetchAdvice: "git fetch --unshallow origin main",
	}, true, nil
}

func resolveOriginHead(cwd string) (localDefaultRef, bool, error) {
	rawOriginHead, hasOriginHead, err := gitOutput(cwd, []string{"symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"}, false)
	if err != nil || !hasOriginHead {
		return localDefaultRef{}, false, err
	}
	const prefix = "refs/remotes/origin/"
	originHead := stripLineEnding(rawOriginHead)
	if !strings.HasPrefix(originHead, prefix) || len(originHead) <= len(prefix) {
		return localDefaultRef{}, false, nil
	}
	// Resolve refs/remotes/origin/HEAD directly inside Git so non-UTF-8 tracking ref names
	// stay byte-exact and match the TypeScript implementation.
	commit, ok, err := gitOutput(cwd, []string{"show-ref", "--verify", "--hash", "--", "refs/remotes/origin/HEAD"}, true)
	if err != nil || !ok {
		return localDefaultRef{}, false, err
	}
	branch := strings.TrimPrefix(originHead, prefix)
	if !utf8.ValidString(branch) {
		return localDefaultRef{
			commit:      commit,
			label:       "origin/HEAD",
			fetchAdvice: "git fetch --unshallow origin",
		}, true, nil
	}
	return localDefaultRef{
		commit:      commit,
		label:       "origin/" + branch,
		fetchAdvice: "git fetch --unshallow origin " + branch,
	}, true, nil
}

func stripLineEnding(value string) string {
	value = strings.TrimSuffix(value, "\n")
	return strings.TrimSuffix(value, "\r")
}

func localBase(cwd string) (string, error) {
	ref, ok, err := resolveLocalDefaultRef(cwd)
	if err != nil {
		return "", err
	}
	if !ok {
		return "", errors.New("there is no origin/main to find the comparison base with. Run: git fetch origin main")
	}
	base, ok, err := gitOutput(cwd, []string{"merge-base", "HEAD", ref.commit}, true)
	if err != nil {
		return "", err
	}
	if !ok {
		return "", fmt.Errorf("HEAD and %s share no fetched history, so the comparison base is unknown. Run: %s", ref.label, ref.fetchAdvice)
	}
	return base, nil
}

type githubEvent struct {
	Before      string `json:"before"`
	PullRequest struct {
		Head struct {
			SHA string `json:"sha"`
		} `json:"head"`
	} `json:"pull_request"`
}

func readEventPayload(env map[string]string) (githubEvent, error) {
	path := env["GITHUB_EVENT_PATH"]
	if path == "" {
		return githubEvent{}, errors.New("GITHUB_EVENT_PATH does not name the event payload, so the comparison base is unknown")
	}
	data, err := os.ReadFile(path) // #nosec G304 -- Explicit GitHub Actions event payload path.
	if err != nil {
		return githubEvent{}, fmt.Errorf("GITHUB_EVENT_PATH does not name a readable event payload (%w), so the comparison base is unknown", err)
	}
	var payload githubEvent
	if err := json.Unmarshal(data, &payload); err != nil {
		return githubEvent{}, fmt.Errorf("cannot parse GITHUB_EVENT_PATH %s: %w", path, err)
	}
	return payload, nil
}

func requireCommitID(value, name string) (string, error) {
	if !commitIDPattern.MatchString(value) {
		return "", fmt.Errorf("%s is %q, not a full commit ID, so the comparison base is unknown", name, value)
	}
	return value, nil
}

func isAllZeros(value string) bool {
	for i := 0; i < len(value); i++ {
		if value[i] != '0' {
			return false
		}
	}
	return len(value) > 0
}

func gitOutput(cwd string, args []string, trim bool) (string, bool, error) {
	cmd := exec.CommandContext(context.Background(), "git", args...) // #nosec G204 -- Fixed git binary with internal comparison arguments.
	cmd.Dir = cwd
	var stdout bytes.Buffer
	var stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	err := cmd.Run()
	if err != nil {
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) {
			return "", false, nil
		}
		return "", false, fmt.Errorf("cannot run git: %w", err)
	}
	out := stdout.String()
	if trim {
		out = strings.TrimSpace(out)
	}
	return out, true, nil
}
