package tools

import (
	"errors"
	"strconv"
)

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

// errLoneSurrogate marks a \u escape for half of a UTF-16 surrogate pair without its other half,
// which encoding/json would silently replace with U+FFFD.
var errLoneSurrogate = errors.New("lone surrogate")

// stringEnd returns the index of the quote closing the string that opens at start.
func stringEnd(src []byte, start int) (int, error) {
	pendingHigh := false
	for i := start + 1; i < len(src); i++ {
		if src[i] == '"' && !pendingHigh {
			return i, nil
		}
		if src[i] != '\\' {
			if pendingHigh {
				return 0, errLoneSurrogate
			}
			continue
		}
		unit, isUnit := escapedUnit(src, i)
		if pendingHigh != (isUnit && unit >= 0xDC00 && unit <= 0xDFFF) {
			return 0, errLoneSurrogate
		}
		pendingHigh = isUnit && unit >= 0xD800 && unit <= 0xDBFF
		i += escapeLength(isUnit) - 1
	}
	return 0, errors.New("unterminated string")
}

// escapeLength is the length of an escape: \uXXXX or a backslash and one character.
func escapeLength(isUnit bool) int {
	if isUnit {
		return len(`\uXXXX`)
	}
	return len(`\n`)
}

// escapedUnit reads the UTF-16 unit of a \uXXXX escape starting at the backslash at i.
func escapedUnit(src []byte, i int) (uint16, bool) {
	if i+5 >= len(src) || src[i+1] != 'u' {
		return 0, false
	}
	n, err := strconv.ParseUint(string(src[i+2:i+6]), 16, 16)
	return uint16(n), err == nil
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
