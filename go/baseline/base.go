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
)

var commitIDPattern = regexp.MustCompile(`^(?:[0-9a-f]{40}|[0-9a-f]{64})$`)

const fetchPullRequestAdvice = "Check out the pull request's merge commit (actions/checkout's default) with fetch-depth: 2."

// ReadAtBase reads the baseline file as it existed at the comparison base, or nil when absent there.
// The base is resolved for the scanned tree and never silently falls back to HEAD:
//   - pull_request synthetic merge commit: its first parent;
//   - push: event.before, or HEAD^ for a newly created branch;
//   - otherwise: merge-base of HEAD and origin/main.
func ReadAtBase(cwd, file string, env map[string]string) ([]byte, error) {
	absCwd, err := filepath.Abs(cwd)
	if err != nil {
		return nil, fmt.Errorf("cannot resolve working directory %s: %w", cwd, err)
	}
	top, ok, err := gitOutput(absCwd, []string{"rev-parse", "--show-toplevel"}, true)
	if err != nil {
		return nil, err
	}
	if !ok {
		return nil, fmt.Errorf("baseline mode needs a Git repository; %s is not in one", absCwd)
	}
	base, err := resolveBase(absCwd, env)
	if err != nil {
		return nil, err
	}
	realTop, err := filepath.EvalSymlinks(top)
	if err != nil {
		return nil, fmt.Errorf("cannot resolve repository root %s: %w", top, err)
	}
	rel, err := repoRelativePath(realTop, top, absCwd, file)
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

func repoRelativePath(realTop, top, absCwd, file string) (string, error) {
	if !filepath.IsAbs(file) {
		realCwd, err := filepath.EvalSymlinks(absCwd)
		if err != nil {
			return "", fmt.Errorf("cannot resolve working directory %s: %w", absCwd, err)
		}
		target := filepath.Clean(filepath.Join(realCwd, file))
		return requireWithinRepo(realTop, target, file)
	}
	clean := filepath.Clean(file)
	if rel, ok := withinRepo(realTop, clean); ok {
		return rel, nil
	}
	if rel, ok := withinRepo(filepath.Clean(top), clean); ok {
		return rel, nil
	}
	resolved, err := resolveViaExistingAncestor(clean)
	if err != nil {
		return "", fmt.Errorf("cannot resolve baseline path %s: %w", file, err)
	}
	return requireWithinRepo(realTop, resolved, file)
}

func withinRepo(root, target string) (string, bool) {
	rel, err := filepath.Rel(root, target)
	if err != nil || rel == "." || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return "", false
	}
	return rel, true
}

func requireWithinRepo(root, target, original string) (string, error) {
	rel, ok := withinRepo(root, target)
	if !ok {
		return "", fmt.Errorf("baseline path %s is outside repository root %s", original, root)
	}
	return rel, nil
}

func resolveViaExistingAncestor(clean string) (string, error) {
	var tail []string
	cur := clean
	for {
		parent := filepath.Dir(cur)
		if parent == cur {
			return "", fmt.Errorf("no existing ancestor for %s", clean)
		}
		tail = append(tail, filepath.Base(cur))
		cur = parent
		real, err := filepath.EvalSymlinks(cur)
		if err == nil {
			return joinReversedTail(real, tail), nil
		}
		if errors.Is(err, os.ErrPermission) {
			return "", fmt.Errorf("eval symlinks %s: %w", cur, err)
		}
	}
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

func localBase(cwd string) (string, error) {
	_, hasMain, err := gitOutput(cwd, []string{"rev-parse", "--verify", "--quiet", "refs/remotes/origin/main"}, true)
	if err != nil {
		return "", err
	}
	if !hasMain {
		return "", errors.New("there is no origin/main to find the comparison base with. Run: git fetch origin main")
	}
	base, ok, err := gitOutput(cwd, []string{"merge-base", "HEAD", "refs/remotes/origin/main"}, true)
	if err != nil {
		return "", err
	}
	if !ok {
		return "", errors.New("HEAD and origin/main share no fetched history, so the comparison base is unknown. Run: git fetch --unshallow origin main")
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
