package tools

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
)

// keyFrame tracks one open object or array while walking tokens.
type keyFrame struct {
	keys    map[string]bool
	wantKey bool
}

// checkKeys rejects what a decoded map can't show: a key repeated in one object, where the last
// copy would silently win, and a "__proto__" key, which the npm CLI's parser turns into a
// prototype. text is plain JSON that already decodes.
func checkKeys(text []byte) error {
	dec := json.NewDecoder(bytes.NewReader(text))
	var stack []*keyFrame
	for {
		tok, err := dec.Token()
		if errors.Is(err, io.EOF) {
			return nil
		}
		if err != nil {
			return err
		}
		stack, err = stepKeys(stack, tok)
		if err != nil {
			return err
		}
	}
}

func stepKeys(stack []*keyFrame, tok json.Token) ([]*keyFrame, error) {
	top := (*keyFrame)(nil)
	if len(stack) > 0 {
		top = stack[len(stack)-1]
	}
	if key, isString := tok.(string); isString && top != nil && top.wantKey {
		return stack, addKey(top, key)
	}
	switch tok {
	case json.Delim('{'):
		return append(stack, &keyFrame{keys: map[string]bool{}, wantKey: true}), nil
	case json.Delim('['):
		return append(stack, &keyFrame{}), nil
	case json.Delim('}'), json.Delim(']'):
		stack = stack[:len(stack)-1]
	}
	// A value just ended; an enclosing object now expects its next key.
	if len(stack) > 0 && stack[len(stack)-1].keys != nil {
		stack[len(stack)-1].wantKey = true
	}
	return stack, nil
}

func addKey(frame *keyFrame, key string) error {
	frame.wantKey = false
	if key == "__proto__" {
		return errors.New(`sets unknown key "__proto__"`)
	}
	if frame.keys[key] {
		return fmt.Errorf(`sets "%s" twice in one object`, key)
	}
	frame.keys[key] = true
	return nil
}
