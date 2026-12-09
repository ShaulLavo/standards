package tools

import "errors"

// standardizeJSONC turns JSON with comments and trailing commas, the dialect standards.json uses,
// into plain JSON for encoding/json. It blanks comments and dangling commas in place, so offsets in
// decode errors still point into the original text. Hand-written rather than a library because the
// Go module is dependency-free: every scaffolded go.mod pins only this module.
func standardizeJSONC(src []byte) ([]byte, error) {
	out := append([]byte(nil), src...)
	pendingComma := -1
	for i := 0; i < len(out); i++ {
		switch c := out[i]; {
		case c == '"':
			end, err := stringEnd(out, i)
			if err != nil {
				return nil, err
			}
			i = end
			pendingComma = -1
		case c == '/' && i+1 < len(out) && (out[i+1] == '/' || out[i+1] == '*'):
			end, err := commentEnd(out, i)
			if err != nil {
				return nil, err
			}
			blank(out[i:end])
			i = end - 1
		case c == ',':
			pendingComma = i
		case c == '}' || c == ']':
			if pendingComma >= 0 {
				out[pendingComma] = ' '
			}
			pendingComma = -1
		case c != ' ' && c != '\t' && c != '\n' && c != '\r':
			pendingComma = -1
		}
	}
	return out, nil
}

// stringEnd returns the index of the quote closing the string that opens at start.
func stringEnd(src []byte, start int) (int, error) {
	for i := start + 1; i < len(src); i++ {
		if src[i] == '\\' {
			i++
			continue
		}
		if src[i] == '"' {
			return i, nil
		}
	}
	return 0, errors.New("unterminated string")
}

// commentEnd returns the index just past the comment that opens at start.
func commentEnd(src []byte, start int) (int, error) {
	if src[start+1] == '/' {
		for i := start + 2; i < len(src); i++ {
			if src[i] == '\n' {
				return i, nil
			}
		}
		return len(src), nil
	}
	for i := start + 2; i+1 < len(src); i++ {
		if src[i] == '*' && src[i+1] == '/' {
			return i + 2, nil
		}
	}
	return 0, errors.New("unterminated block comment")
}

// blank replaces a comment with spaces, keeping newlines so line numbers survive.
func blank(b []byte) {
	for i, c := range b {
		if c != '\n' && c != '\r' {
			b[i] = ' '
		}
	}
}
