package rtc

import (
	"bytes"
	"encoding/json"
	"log"
	"net/http"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Per-operator transmit rules from the Youth Console gateway:
//
//	X-YC-TX:         "rx" = receive only; anything else may transmit
//	X-YC-Bands:      comma list of Flex band ids (160,80,...,6) the operator may
//	                 transmit on; empty or missing = all bands
//	X-YC-Band-Lock:  "1" = may not even tune outside those bands
const (
	txHeader       = "X-YC-TX"
	bandsHeader    = "X-YC-Bands"
	bandLockHeader = "X-YC-Band-Lock"
	userHeader     = "X-YC-User"
)

type bandRange struct {
	id       string
	low, top float64 // MHz
}

// Amateur band edges (IARU Region 1, a little wider so edge-of-band work is not refused).
var hamBands = []bandRange{ //nolint:gochecknoglobals
	{"160", 1.8, 2.0},
	{"80", 3.5, 3.8},
	{"60", 5.3, 5.45},
	{"40", 7.0, 7.2},
	{"30", 10.1, 10.15},
	{"20", 14.0, 14.35},
	{"17", 18.068, 18.168},
	{"15", 21.0, 21.45},
	{"12", 24.89, 24.99},
	{"10", 28.0, 29.7},
	{"6", 50.0, 52.0},
}

type txPolicy struct {
	rxOnly   bool
	bands    []bandRange // nil = all bands
	lockTune bool
}

func (p txPolicy) active() bool {
	return p.rxOnly || p.bands != nil
}

func parseTxPolicy(h http.Header) txPolicy {
	var p txPolicy

	p.rxOnly = strings.EqualFold(strings.TrimSpace(h.Get(txHeader)), "rx")

	if raw := strings.TrimSpace(h.Get(bandsHeader)); raw != "" {
		p.bands = []bandRange{}

		for _, id := range strings.Split(raw, ",") {
			id = strings.TrimSuffix(strings.ToLower(strings.TrimSpace(id)), "m")
			for _, b := range hamBands {
				if b.id == id {
					p.bands = append(p.bands, b)
				}
			}
		}
	}

	p.lockTune = p.bands != nil && strings.TrimSpace(h.Get(bandLockHeader)) == "1"

	return p
}

func (p txPolicy) inBands(mhz float64) bool {
	if p.bands == nil {
		return true
	}

	for _, b := range p.bands {
		if mhz >= b.low && mhz <= b.top {
			return true
		}
	}

	return false
}

func (p txPolicy) bandAllowed(id string) bool {
	if p.bands == nil {
		return true
	}

	id = strings.TrimSuffix(strings.ToLower(id), "m")
	for _, b := range p.bands {
		if b.id == id {
			return true
		}
	}

	return false
}

// sliceTracker follows the radio's slice status lines so the server knows the
// transmit slice's frequency without trusting the browser.
type sliceTracker struct {
	mu     sync.Mutex
	slices map[string]*sliceInfo

	// Transmissions, from the radio's interlock state.
	txStart time.Time
	txFreq0 float64
	txMode0 string
	onTx    func(start time.Time, seconds float64, freqMHz float64, mode string)

	// The first MIC profile the radio reported on this connection: the station's own.
	stationMic string
}

type sliceInfo struct {
	freq float64
	mode string
	tx   bool
}

// setOnTx registers who hears about finished transmissions.
func (t *sliceTracker) setOnTx(fn func(start time.Time, seconds float64, freqMHz float64, mode string)) {
	t.mu.Lock()
	t.onTx = fn
	t.mu.Unlock()
}

func (t *sliceTracker) txSliceLocked() *sliceInfo {
	for _, s := range t.slices {
		if s.tx {
			return s
		}
	}

	return nil
}

// observeInterlock notes "interlock ... state=TRANSMITTING" and its end.
func (t *sliceTracker) observeInterlock(words []string) {
	state := ""

	for _, kv := range words {
		if v, ok := strings.CutPrefix(kv, "state="); ok {
			state = v
		}
	}

	if state == "" {
		return
	}

	t.mu.Lock()

	on := state == "TRANSMITTING" || state == "UNKEY_REQUESTED"
	if on && t.txStart.IsZero() {
		t.txStart = time.Now()
		if s := t.txSliceLocked(); s != nil {
			t.txFreq0, t.txMode0 = s.freq, s.mode
		}
		t.mu.Unlock()

		return
	}

	if on || t.txStart.IsZero() {
		t.mu.Unlock()

		return
	}

	start, freq, mode, fn := t.txStart, t.txFreq0, t.txMode0, t.onTx
	t.txStart = time.Time{}
	t.mu.Unlock()

	if fn != nil {
		fn(start, time.Since(start).Seconds(), freq, mode)
	}
}

func newSliceTracker() *sliceTracker {
	return &sliceTracker{slices: map[string]*sliceInfo{}}
}

// observe reads one line from the radio, e.g. "S1A2B|slice 0 RF_frequency=14.074000 tx=1".
func (t *sliceTracker) observe(line string) {
	_, body, ok := strings.Cut(strings.TrimSpace(line), "|")
	if !ok || !strings.HasPrefix(line, "S") {
		return
	}

	words := strings.Fields(body)
	if len(words) >= 3 && words[0] == "profile" && words[1] == "mic" {
		t.observeMicProfile(words[2:])

		return
	}

	if len(words) >= 2 && words[0] == "interlock" {
		t.observeInterlock(words[1:])

		return
	}

	if len(words) < 3 || words[0] != "slice" {
		return
	}

	t.mu.Lock()
	defer t.mu.Unlock()

	id := words[1]

	s := t.slices[id]
	if s == nil {
		s = &sliceInfo{}
		t.slices[id] = s
	}

	for _, kv := range words[2:] {
		key, val, _ := strings.Cut(kv, "=")
		switch key {
		case "RF_frequency":
			if f, err := strconv.ParseFloat(val, 64); err == nil {
				s.freq = f
			}
		case "mode":
			s.mode = val
		case "tx":
			s.tx = val == "1"
		case "in_use":
			if val == "0" {
				delete(t.slices, id)

				return
			}
		}
	}
}

// observeMicProfile keeps the first "profile mic current=<name>" of the connection.
func (t *sliceTracker) observeMicProfile(kvs []string) {
	for _, kv := range kvs {
		key, val, ok := strings.Cut(kv, "=")
		if !ok || key != "current" {
			continue
		}

		name := strings.ToLower(unquote(val))

		t.mu.Lock()
		if t.stationMic == "" && name != "" {
			t.stationMic = name
		}
		t.mu.Unlock()
	}
}

// stationMicProfile is the radio's MIC profile from before this session (lower case), or "".
func (t *sliceTracker) stationMicProfile() string {
	t.mu.Lock()
	defer t.mu.Unlock()

	return t.stationMic
}

// txSlice returns a transmit slice's id and mode, a digital one first (other clients have their own), or "".
func (t *sliceTracker) txSlice() (id, mode string) {
	t.mu.Lock()
	defer t.mu.Unlock()

	for k, s := range t.slices {
		if s.tx && (id == "" || daxModes[strings.ToLower(s.mode)]) {
			id, mode = k, s.mode
		}
	}

	return id, mode
}

// txFreq returns the transmit slice's frequency in MHz, or 0 if unknown.
func (t *sliceTracker) txFreq() float64 {
	t.mu.Lock()
	defer t.mu.Unlock()

	for _, s := range t.slices {
		if s.tx {
			return s.freq
		}
	}

	return 0
}

// keysTransmitter reports whether a command can put the radio on the air.
func keysTransmitter(words []string) bool {
	joined := strings.Join(words, " ")

	switch {
	case joined == "xmit 1", joined == "xmit on":
		return true
	case strings.HasPrefix(joined, "transmit tune ") && (words[2] == "1" || words[2] == "on"):
		return true
	case strings.HasPrefix(joined, "cwx send "), strings.HasPrefix(joined, "cwx macro send "):
		return true
	case strings.HasPrefix(joined, "dvk playback_start"), strings.HasPrefix(joined, "atu start"):
		return true
	case strings.HasPrefix(joined, "cw key "), strings.HasPrefix(joined, "cw ptt "):
		return true
	case strings.HasPrefix(joined, "transmit set ") && strings.Contains(joined, "vox_enable=1"):
		return true
	}

	return false
}

// policyAllows checks one command against the operator's transmit rules.
func (p txPolicy) policyAllows(cmd string, slices *sliceTracker) (bool, string) {
	if !p.active() {
		return true, ""
	}

	words := strings.Fields(strings.ToLower(cmd))
	if len(words) == 0 {
		return true, ""
	}

	if keysTransmitter(words) {
		if p.rxOnly {
			return false, "receive only"
		}

		if f := slices.txFreq(); !p.inBands(f) {
			return false, "transmit outside allowed bands"
		}
	}

	if !p.lockTune {
		return true, ""
	}

	// A spot click retunes the radio wherever the spot is.
	if len(words) >= 2 && words[0] == "spot" && words[1] == "trigger" {
		return false, "spots can jump to other bands"
	}

	// "slice tune <id> <MHz> ..."
	if len(words) >= 4 && words[0] == "slice" && words[1] == "tune" {
		if f, err := strconv.ParseFloat(words[3], 64); err == nil && !p.inBands(f) {
			return false, "tuning outside allowed bands"
		}
	}

	for _, kv := range words {
		key, val, ok := strings.Cut(kv, "=")
		if !ok {
			continue
		}

		switch key {
		case "freq", "rf_frequency":
			if (words[0] == "slice" || words[0] == "display") && len(words) > 1 {
				if f, err := strconv.ParseFloat(val, 64); err == nil && !p.inBands(f) {
					return false, "tuning outside allowed bands"
				}
			}
		case "rx_freq", "tx_freq":
			if words[0] == "spot" {
				if f, err := strconv.ParseFloat(val, 64); err == nil && f > 0 && !p.inBands(f) {
					return false, "spot outside allowed bands"
				}
			}
		case "band":
			if words[0] == "display" && !p.bandAllowed(val) {
				return false, "band not allowed"
			}
		}
	}

	if len(words) >= 2 && words[0] == "memory" && words[1] == "apply" {
		return false, "memories can jump to other bands"
	}

	return true, ""
}

// filterPolicyCommands rewrites refused commands like filterOperatorCommands.
func filterPolicyCommands(data []byte, p txPolicy, slices *sliceTracker, onBlocked func(cmd, why string)) []byte {
	if !p.active() {
		return data
	}

	lines := strings.SplitAfter(string(data), "\n")
	changed := false

	for i, line := range lines {
		body := strings.TrimRight(line, "\r\n")

		m := reCommandLine.FindStringSubmatch(body)
		if m == nil {
			continue
		}

		ok, why := p.policyAllows(m[2], slices)
		if ok {
			continue
		}

		if onBlocked != nil {
			onBlocked(m[2], why)
		}

		lines[i] = m[1] + "yc_blocked_for_operators" + line[len(body):]
		changed = true
	}

	if !changed {
		return data
	}

	return []byte(strings.Join(lines, ""))
}

// reportTx tells the Youth Console gateway about one transmission (for its activity log).
// YC_EVENTS_URL is e.g. http://127.0.0.1:3000/yc/internal/tx; unset = no reports.
func reportTx(user, radio string, start time.Time, seconds, freqMHz float64, mode string) {
	url := os.Getenv("YC_EVENTS_URL")
	if url == "" || user == "" {
		return
	}

	body, _ := json.Marshal(map[string]any{
		"user": user, "radio": radio, "start": start.UTC().Format(time.RFC3339),
		"seconds": seconds, "freq_mhz": freqMHz, "mode": mode,
	})

	go func() {
		client := http.Client{Timeout: 5 * time.Second}

		resp, err := client.Post(url, "application/json", bytes.NewReader(body))
		if err != nil {
			log.Printf("[yc] tx report: %v", err)

			return
		}

		_ = resp.Body.Close()
	}()
}
