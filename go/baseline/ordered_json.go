package baseline

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
)

type jsonField struct {
	key string
	raw json.RawMessage
}

// orderedObject preserves key order and consumer-owned extra fields when rewriting baselines.
type orderedObject struct {
	fields []jsonField
}

func parseOrderedObject(data []byte) (*orderedObject, error) {
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.UseNumber()
	tok, err := dec.Token()
	if err != nil {
		return nil, err
	}
	delim, ok := tok.(json.Delim)
	if !ok || delim != '{' {
		return nil, errors.New("expected JSON object")
	}
	obj := &orderedObject{}
	for dec.More() {
		keyTok, err := dec.Token()
		if err != nil {
			return nil, err
		}
		key, ok := keyTok.(string)
		if !ok {
			return nil, errors.New("expected string key")
		}
		var raw json.RawMessage
		if err := dec.Decode(&raw); err != nil {
			return nil, err
		}
		obj.set(key, raw)
	}
	endTok, err := dec.Token()
	if err != nil {
		return nil, err
	}
	if endDelim, ok := endTok.(json.Delim); !ok || endDelim != '}' {
		return nil, errors.New("expected closing brace")
	}
	if err := ensureEOF(dec); err != nil {
		return nil, err
	}
	return obj, nil
}

func ensureEOF(dec *json.Decoder) error {
	var extra any
	err := dec.Decode(&extra)
	if errors.Is(err, io.EOF) {
		return nil
	}
	if err != nil {
		return err
	}
	return errors.New("unexpected trailing JSON token")
}

func (o *orderedObject) get(key string) (json.RawMessage, bool) {
	for _, field := range o.fields {
		if field.key == key {
			return field.raw, true
		}
	}
	return nil, false
}

func (o *orderedObject) set(key string, raw json.RawMessage) {
	for i := range o.fields {
		if o.fields[i].key == key {
			o.fields[i].raw = raw
			return
		}
	}
	o.fields = append(o.fields, jsonField{key: key, raw: raw})
}

func (o *orderedObject) cloneWith(key string, raw json.RawMessage) *orderedObject {
	copied := make([]jsonField, len(o.fields))
	copy(copied, o.fields)
	next := &orderedObject{fields: copied}
	next.set(key, raw)
	return next
}

func (o *orderedObject) MarshalJSON() ([]byte, error) {
	var buf bytes.Buffer
	buf.WriteByte('{')
	for i, field := range o.fields {
		if i > 0 {
			buf.WriteByte(',')
		}
		encodedKey, err := json.Marshal(field.key)
		if err != nil {
			return nil, err
		}
		buf.Write(encodedKey)
		buf.WriteByte(':')
		buf.Write(field.raw)
	}
	buf.WriteByte('}')
	return buf.Bytes(), nil
}

func marshalIndented(value any) ([]byte, error) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	enc.SetIndent("", "  ")
	if err := enc.Encode(value); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}
