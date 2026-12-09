package tools

import "errors"

// standardizeJSONC turns JSON with comments and trailing commas, the dialect standards.json uses,
// into plain JSON for encoding/json. It blanks comments and dangling commas in place, so offsets in
// decode errors still point into the original text. Hand-written rather than a library because the
// Go module is dependency-free: every scaffolded go.mod pins only this module.
func standardizeJSONC(src []byte) ([]byte, error) {
	out := append([]byte(nil), src...)
	// last is the latest byte outside whitespace and comments; a comma is a trailing comma only when
	// it follows a value, so "{,}" and "[1,,]" stay invalid.
	var last byte
	trailing := -1
	for i := 0; i < len(out); i++ {
		c := out[i]
		switch {
		case c == ' ' || c == '\t' || c == '\n' || c == '\r':
			continue
		case c == '/' && i+1 < len(out) && (out[i+1] == '/' || out[i+1] == '*'):
			end, err := commentEnd(out, i)
			if err != nil {
				return nil, err
			}
			blank(out[i:end])
			i = end - 1
			continue
		case c == '"':
			end, err := stringEnd(out, i)
			if err != nil {
				return nil, err
			}
			i = end
		case c == ',':
			trailing = -1
			if afterValue(last) {
				trailing = i
			}
		case (c == '}' || c == ']') && trailing >= 0:
			out[trailing] = ' '
		}
		if c != ',' {
			trailing = -1
		}
		last = c
	}
	return out, nil
}

// afterValue reports whether a comma after b can close a value: a string, number, literal, object
// or array.
func afterValue(b byte) bool {
	return b != 0 && b != '{' && b != '[' && b != ',' && b != ':'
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
			if src[i] == '\n' || src[i] == '\r' {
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
