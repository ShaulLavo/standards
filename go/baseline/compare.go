// Package baseline implements the shared shrink-only baseline comparison and Git base resolution.
package baseline

import (
	"bytes"
	"encoding/json"
	"fmt"
	"math"
	"strconv"
	"strings"
	"unicode"
)

const (
	// CoverageFull means the producer scanned everything its baseline covers.
	CoverageFull = "full"
	// CoveragePartial means complete measures for a subset of keys.
	CoveragePartial = "partial"

	// VerdictPass means zero findings and a valid scan and baseline.
	VerdictPass = "pass"
	// VerdictFindings means the scan or baseline broke a policy rule (exit 1).
	VerdictFindings = "findings"
	// VerdictInvalid means no trustworthy verdict could be reached (exit 2).
	VerdictInvalid = "invalid"

	maxSafeInt = 9007199254740991
	baseSuffix = " at the comparison base"
)

// ScanRecord is one finding: the producer's stable key and its positive integer measure.
type ScanRecord struct {
	Key     string `json:"key"`
	Measure int    `json:"measure"`
}

// ScanResult is the validated producer output contract.
type ScanResult struct {
	Inputs   int          `json:"inputs"`
	Coverage string       `json:"coverage"`
	Records  []ScanRecord `json:"records"`
}

// ValidScan is a ScanResult that passed ValidateScan or ValidateScanJSON.
type ValidScan struct {
	inputs   int
	coverage string
	records  []ScanRecord
}

// Inputs returns the positive count of scanned inputs.
func (s ValidScan) Inputs() int { return s.inputs }

// Coverage returns "full" or "partial".
func (s ValidScan) Coverage() string { return s.coverage }

// Records returns a copy of the validated scan records.
func (s ValidScan) Records() []ScanRecord {
	out := make([]ScanRecord, len(s.records))
	copy(out, s.records)
	return out
}

// Diagnostic describes one scan, baseline, or comparison problem.
type Diagnostic struct {
	Code    string `json:"code"`
	Key     string `json:"key,omitempty"`
	Message string `json:"message"`
}

// Comparison is the pure outcome of comparing a scan against baselines.
type Comparison struct {
	Verdict     string       `json:"verdict"`
	Diagnostics []Diagnostic `json:"diagnostics"`
}

type entry struct {
	key       string
	allowance int
	fields    *orderedObject
}

type parsedBaseline struct {
	fields  *orderedObject
	entries []entry
}

// ValidateScan validates an in-memory ScanResult at the producer boundary.
func ValidateScan(scan ScanResult) (ValidScan, []Diagnostic) {
	var shape []Diagnostic
	if scan.Inputs < 0 || scan.Inputs > maxSafeInt {
		shape = append(shape, Diagnostic{Code: "invalid-scan", Message: `the scan needs an "inputs" count`})
	}
	if scan.Coverage != CoverageFull && scan.Coverage != CoveragePartial {
		shape = append(shape, Diagnostic{Code: "invalid-scan", Message: `the scan needs a "coverage" of "full" or "partial"`})
	}
	if scan.Records == nil {
		shape = append(shape, Diagnostic{Code: "invalid-scan", Message: `the scan needs a "records" list`})
	}
	if len(shape) > 0 {
		return ValidScan{}, shape
	}
	if scan.Inputs == 0 {
		return ValidScan{}, []Diagnostic{{
			Code:    "zero-inputs",
			Message: "the scan processed zero inputs; check the paths, scope and ignore patterns",
		}}
	}
	var recordErrors []Diagnostic
	for i, rec := range scan.Records {
		recordErrors = append(recordErrors, validateRecordFields(rec.Key != "", rec.Measure > 0 && rec.Measure <= maxSafeInt, i+1)...)
	}
	if len(recordErrors) > 0 {
		return ValidScan{}, recordErrors
	}
	if dups := duplicateRecordDiagnostics(scan.Records); len(dups) > 0 {
		return ValidScan{}, dups
	}
	copied := make([]ScanRecord, len(scan.Records))
	copy(copied, scan.Records)
	return ValidScan{inputs: scan.Inputs, coverage: scan.Coverage, records: copied}, nil
}

// ValidateScanJSON validates raw JSON scan bytes with full type and number fidelity.
func ValidateScanJSON(data []byte) (ValidScan, []Diagnostic) {
	obj, err := parseOrderedObject(data)
	if err != nil {
		return ValidScan{}, []Diagnostic{
			{Code: "invalid-scan", Message: `the scan needs an "inputs" count`},
			{Code: "invalid-scan", Message: `the scan needs a "coverage" of "full" or "partial"`},
			{Code: "invalid-scan", Message: `the scan needs a "records" list`},
		}
	}
	inputsRaw, hasInputs := obj.get("inputs")
	inputs, okInputs := parseNonNegativeSafeInt(inputsRaw)
	covRaw, hasCov := obj.get("coverage")
	coverage, okCov := parseJSONString(covRaw)
	if !hasCov || (coverage != CoverageFull && coverage != CoveragePartial) {
		okCov = false
	}
	recordsRaw, hasRecords := obj.get("records")
	rawRecords, okRecords := parseJSONArray(recordsRaw)

	var shape []Diagnostic
	if !hasInputs || !okInputs {
		shape = append(shape, Diagnostic{Code: "invalid-scan", Message: `the scan needs an "inputs" count`})
	}
	if !okCov {
		shape = append(shape, Diagnostic{Code: "invalid-scan", Message: `the scan needs a "coverage" of "full" or "partial"`})
	}
	if !hasRecords || !okRecords {
		shape = append(shape, Diagnostic{Code: "invalid-scan", Message: `the scan needs a "records" list`})
	}
	if len(shape) > 0 {
		return ValidScan{}, shape
	}
	if inputs == 0 {
		return ValidScan{}, []Diagnostic{{
			Code:    "zero-inputs",
			Message: "the scan processed zero inputs; check the paths, scope and ignore patterns",
		}}
	}
	records, recordErrors := parseScanRecords(rawRecords)
	if len(recordErrors) > 0 {
		return ValidScan{}, recordErrors
	}
	if dups := duplicateRecordDiagnostics(records); len(dups) > 0 {
		return ValidScan{}, dups
	}
	return ValidScan{inputs: inputs, coverage: coverage, records: records}, nil
}

func parseScanRecords(rawRecords []json.RawMessage) ([]ScanRecord, []Diagnostic) {
	records := make([]ScanRecord, 0, len(rawRecords))
	var problems []Diagnostic
	for i, item := range rawRecords {
		pos := i + 1
		obj, err := parseOrderedObject(item)
		if err != nil {
			problems = append(problems, Diagnostic{
				Code:    "invalid-scan",
				Message: fmt.Sprintf("scan record %d must be an object", pos),
			})
			continue
		}
		keyRaw, hasKey := obj.get("key")
		key, okKey := parseJSONString(keyRaw)
		measureRaw, hasMeasure := obj.get("measure")
		measure, okMeasure := parsePositiveSafeInt(measureRaw)
		itemProblems := validateRecordFields(hasKey && okKey && key != "", hasMeasure && okMeasure, pos)
		if len(itemProblems) > 0 {
			problems = append(problems, itemProblems...)
			continue
		}
		records = append(records, ScanRecord{Key: key, Measure: measure})
	}
	return records, problems
}

func validateRecordFields(validKey, validMeasure bool, pos int) []Diagnostic {
	at := fmt.Sprintf("scan record %d", pos)
	var problems []Diagnostic
	if !validKey {
		problems = append(problems, Diagnostic{Code: "invalid-scan", Message: at + ` needs a non-empty "key"`})
	}
	if !validMeasure {
		problems = append(problems, Diagnostic{Code: "invalid-scan", Message: at + ` needs a "measure" that is a positive integer`})
	}
	return problems
}

func duplicateRecordDiagnostics(records []ScanRecord) []Diagnostic {
	keys := make([]string, len(records))
	for i, rec := range records {
		keys[i] = rec.Key
	}
	var diags []Diagnostic
	for _, key := range duplicateStrings(keys) {
		diags = append(diags, Diagnostic{
			Code:    "duplicate-record",
			Key:     key,
			Message: fmt.Sprintf("%s: the scan lists it more than once", key),
		})
	}
	return diags
}

// Compare compares a validated scan with current and comparison-base baseline contents.
// A nil baseline slice means the baseline file is absent (zero mode).
func Compare(scan ValidScan, baseline []byte, baseBaseline []byte) Comparison {
	if baseline == nil {
		diags := make([]Diagnostic, 0, len(scan.records))
		for _, rec := range scan.records {
			diags = append(diags, unlistedDiagnostic(rec))
		}
		return judge(diags)
	}
	current, diags := parseBaseline(baseline, "")
	if len(diags) > 0 {
		return invalid(diags)
	}
	var base *parsedBaseline
	if baseBaseline == nil {
		base = &parsedBaseline{fields: &orderedObject{}, entries: nil}
	} else {
		var baseDiags []Diagnostic
		base, baseDiags = parseBaseline(baseBaseline, baseSuffix)
		if len(baseDiags) > 0 {
			return invalid(baseDiags)
		}
	}

	allowances := make(map[string]int, len(current.entries))
	for _, e := range current.entries {
		allowances[e.key] = e.allowance
	}
	measures := make(map[string]int, len(scan.records))
	for _, rec := range scan.records {
		measures[rec.Key] = rec.Measure
	}
	baseAllowances := make(map[string]int, len(base.entries))
	for _, e := range base.entries {
		baseAllowances[e.key] = e.allowance
	}

	var problems []Diagnostic
	for _, rec := range scan.records {
		problems = append(problems, checkRecord(rec, allowances)...)
	}
	for _, e := range current.entries {
		problems = append(problems, checkGrowth(e, baseAllowances)...)
		if scan.coverage == CoverageFull {
			problems = append(problems, checkStale(e, measures)...)
		}
	}
	return judge(problems)
}

// Shrink deletes gone entries and lowers allowances to their current measure, preserving extra fields and key order.
func Shrink(scan ValidScan, baseline []byte) ([]byte, *Comparison) {
	if scan.coverage != CoverageFull {
		comp := invalid([]Diagnostic{{
			Code:    "partial-shrink",
			Message: "--shrink needs a full-coverage scan; a partial scan cannot show which entries are stale",
		}})
		return nil, &comp
	}
	parsed, diags := parseBaseline(baseline, "")
	if len(diags) > 0 {
		comp := invalid(diags)
		return nil, &comp
	}
	measures := make(map[string]int, len(scan.records))
	for _, rec := range scan.records {
		measures[rec.Key] = rec.Measure
	}
	kept := make([]*orderedObject, 0, len(parsed.entries))
	for _, e := range parsed.entries {
		measure, ok := measures[e.key]
		if !ok {
			continue
		}
		kept = append(kept, loweredEntry(e, measure))
	}
	encodedEntries, err := json.Marshal(kept)
	if err != nil {
		comp := invalid([]Diagnostic{malformedDiagnostic(err.Error())})
		return nil, &comp
	}
	updated := parsed.fields.cloneWith("entries", encodedEntries)
	text, err := marshalIndented(updated)
	if err != nil {
		comp := invalid([]Diagnostic{malformedDiagnostic(err.Error())})
		return nil, &comp
	}
	return text, nil
}

func loweredEntry(e entry, measure int) *orderedObject {
	if measure >= e.allowance {
		return e.fields
	}
	return e.fields.cloneWith("allowance", json.RawMessage(strconv.Itoa(measure)))
}

func checkRecord(rec ScanRecord, allowances map[string]int) []Diagnostic {
	allowance, ok := allowances[rec.Key]
	if !ok {
		return []Diagnostic{unlistedDiagnostic(rec)}
	}
	if rec.Measure <= allowance {
		return nil
	}
	return []Diagnostic{{
		Code:    "over-allowance",
		Key:     rec.Key,
		Message: fmt.Sprintf("%s: measures %d, above its allowance of %d", rec.Key, rec.Measure, allowance),
	}}
}

func checkGrowth(e entry, baseAllowances map[string]int) []Diagnostic {
	base, ok := baseAllowances[e.key]
	if !ok {
		return []Diagnostic{{
			Code:    "not-at-base",
			Key:     e.key,
			Message: fmt.Sprintf("%s: the entry is not in the baseline%s; a baseline never gains entries", e.key, baseSuffix),
		}}
	}
	if e.allowance <= base {
		return nil
	}
	return []Diagnostic{{
		Code:    "raised",
		Key:     e.key,
		Message: fmt.Sprintf("%s: allowance %d is above %d%s; allowances only shrink", e.key, e.allowance, base, baseSuffix),
	}}
}

func checkStale(e entry, measures map[string]int) []Diagnostic {
	measure, ok := measures[e.key]
	if !ok {
		return []Diagnostic{{
			Code:    "stale",
			Key:     e.key,
			Message: fmt.Sprintf("%s: no longer found; delete the entry (--shrink does it)", e.key),
		}}
	}
	if measure >= e.allowance {
		return nil
	}
	return []Diagnostic{{
		Code:    "stale",
		Key:     e.key,
		Message: fmt.Sprintf("%s: measures %d, below its allowance of %d; lower it (--shrink does it)", e.key, measure, e.allowance),
	}}
}

func unlistedDiagnostic(rec ScanRecord) Diagnostic {
	return Diagnostic{
		Code:    "unlisted",
		Key:     rec.Key,
		Message: fmt.Sprintf("%s: measures %d and has no baseline entry", rec.Key, rec.Measure),
	}
}

func parseBaseline(data []byte, where string) (*parsedBaseline, []Diagnostic) {
	if !json.Valid(data) {
		return nil, []Diagnostic{malformedDiagnostic(fmt.Sprintf("the baseline%s is not valid JSON", where))}
	}
	obj, err := parseOrderedObject(data)
	if err != nil {
		return nil, []Diagnostic{malformedDiagnostic(fmt.Sprintf(`the baseline%s must be a JSON object with an "entries" list`, where))}
	}
	rawEntriesField, hasEntries := obj.get("entries")
	rawEntries, okEntries := parseJSONArray(rawEntriesField)
	if !hasEntries || !okEntries {
		return nil, []Diagnostic{malformedDiagnostic(fmt.Sprintf(`the baseline%s must be a JSON object with an "entries" list`, where))}
	}
	entries := make([]entry, 0, len(rawEntries))
	var problems []Diagnostic
	for i, rawItem := range rawEntries {
		parsed, itemProblems := parseEntry(rawItem, i+1, where)
		if len(itemProblems) > 0 {
			problems = append(problems, itemProblems...)
			continue
		}
		entries = append(entries, parsed)
	}
	if len(problems) > 0 {
		return nil, problems
	}
	keys := make([]string, len(entries))
	for i, e := range entries {
		keys[i] = e.key
	}
	if dups := duplicateStrings(keys); len(dups) > 0 {
		dupDiags := make([]Diagnostic, 0, len(dups))
		for _, key := range dups {
			dupDiags = append(dupDiags, Diagnostic{
				Code:    "duplicate-key",
				Key:     key,
				Message: fmt.Sprintf("%s: listed more than once in the baseline%s", key, where),
			})
		}
		return nil, dupDiags
	}
	return &parsedBaseline{fields: obj, entries: entries}, nil
}

func parseEntry(raw json.RawMessage, pos int, where string) (entry, []Diagnostic) {
	at := fmt.Sprintf("baseline%s entry %d", where, pos)
	obj, err := parseOrderedObject(raw)
	if err != nil {
		return entry{}, []Diagnostic{malformedDiagnostic(at + " must be an object")}
	}
	keyRaw, hasKey := obj.get("key")
	key, okKey := parseJSONString(keyRaw)
	allowanceRaw, hasAllowance := obj.get("allowance")
	allowance, okAllowance := parsePositiveSafeInt(allowanceRaw)
	reasonRaw, hasReason := obj.get("reason")
	reason, okReason := parseJSONString(reasonRaw)

	var problems []Diagnostic
	if !hasKey || !okKey || key == "" {
		problems = append(problems, malformedDiagnostic(at+` needs a non-empty "key"`))
	}
	if !hasAllowance || !okAllowance {
		problems = append(problems, malformedDiagnostic(at+` needs an "allowance" that is a positive integer`))
	}
	if !hasReason || !okReason || !isReason(reason) {
		problems = append(problems, malformedDiagnostic(at+` needs a trimmed, single-line, non-empty "reason"`))
	}
	if len(problems) > 0 {
		return entry{}, problems
	}
	return entry{key: key, allowance: allowance, fields: obj}, nil
}

func isReason(value string) bool {
	if value == "" {
		return false
	}
	if strings.TrimFunc(value, isJSSpace) != value {
		return false
	}
	for _, r := range value {
		if r == '\r' || r == '\n' || r == '\u2028' || r == '\u2029' {
			return false
		}
	}
	return true
}

func isJSSpace(r rune) bool {
	return unicode.IsSpace(r) || r == '\uFEFF'
}

func duplicateStrings(items []string) []string {
	seen := make(map[string]struct{}, len(items))
	added := make(map[string]struct{})
	var repeated []string
	for _, item := range items {
		if _, exists := seen[item]; exists {
			if _, recorded := added[item]; !recorded {
				added[item] = struct{}{}
				repeated = append(repeated, item)
			}
			continue
		}
		seen[item] = struct{}{}
	}
	return repeated
}

func judge(diagnostics []Diagnostic) Comparison {
	if len(diagnostics) == 0 {
		return Comparison{Verdict: VerdictPass, Diagnostics: []Diagnostic{}}
	}
	return Comparison{Verdict: VerdictFindings, Diagnostics: diagnostics}
}

func invalid(diagnostics []Diagnostic) Comparison {
	return Comparison{Verdict: VerdictInvalid, Diagnostics: diagnostics}
}

func malformedDiagnostic(message string) Diagnostic {
	return Diagnostic{Code: "malformed", Message: message}
}

func parseJSONString(raw json.RawMessage) (string, bool) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || trimmed[0] != '"' {
		return "", false
	}
	var value string
	if err := json.Unmarshal(trimmed, &value); err != nil {
		return "", false
	}
	return value, true
}

func parseJSONArray(raw json.RawMessage) ([]json.RawMessage, bool) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || trimmed[0] != '[' {
		return nil, false
	}
	var items []json.RawMessage
	if err := json.Unmarshal(trimmed, &items); err != nil {
		return nil, false
	}
	return items, true
}

func parseNonNegativeSafeInt(raw json.RawMessage) (int, bool) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || (trimmed[0] != '-' && (trimmed[0] < '0' || trimmed[0] > '9')) {
		return 0, false
	}
	var f float64
	if err := json.Unmarshal(trimmed, &f); err != nil {
		return 0, false
	}
	if math.IsNaN(f) || math.IsInf(f, 0) || f != math.Trunc(f) || f < 0 || f > maxSafeInt {
		return 0, false
	}
	return int(f), true
}

func parsePositiveSafeInt(raw json.RawMessage) (int, bool) {
	value, ok := parseNonNegativeSafeInt(raw)
	return value, ok && value > 0
}
