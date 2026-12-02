package rtc

import (
	"context"
	"encoding/json"
	"log"
	"net"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Band guard: bands a radio must not transmit on right now, whoever operates
// it (admins too). The station uses it so RUN1 never transmits on the band
// RUN2 is on. The Youth Console gateway answers YC_GUARD_URL with
//
//	{"radios": {"10.10.73.50": ["20"]}, "max_rf": {"10.10.73.50": 30}}
//
// An unreachable gateway or an old answer blocks nothing (MOAS offline = no block).
// max_rf (7.2.2) is the RF power (percent) a radio may not go above while its linear
// amplifier is in Operate; it holds for every client, admins too.
const guardStale = 5 * time.Second

type bandGuard struct {
	mu      sync.Mutex
	blocked map[string][]string
	maxRf   map[string]int
	at      time.Time
}

var (
	guard     = &bandGuard{} //nolint:gochecknoglobals
	guardOn   bool           //nolint:gochecknoglobals // set once at start, before any session
	guardOnce sync.Once      //nolint:gochecknoglobals
)

// startGuardOnce starts the band guard for the life of the process.
func startGuardOnce(url string) {
	guardOnce.Do(func() {
		if url != "" {
			guardOn = true
			startBandGuard(context.Background(), url)
		}
	})
}

// set stores a fresh answer from the gateway.
func (g *bandGuard) set(blocked map[string][]string, at time.Time) {
	g.setAll(blocked, nil, at)
}

func (g *bandGuard) setAll(blocked map[string][]string, maxRf map[string]int, at time.Time) {
	g.mu.Lock()
	g.blocked, g.maxRf, g.at = blocked, maxRf, at
	g.mu.Unlock()
}

// maxRfPower is the RF power cap for this radio right now, or -1 for none (or unknown).
func (g *bandGuard) maxRfPower(radioAddr string, now time.Time) int {
	host, _, err := net.SplitHostPort(radioAddr)
	if err != nil {
		host = radioAddr
	}

	g.mu.Lock()
	defer g.mu.Unlock()

	if now.Sub(g.at) > guardStale {
		return -1
	}

	if v, ok := g.maxRf[strings.ToLower(host)]; ok && v >= 0 && v <= 100 {
		return v
	}

	return -1
}

// startBandGuard polls the gateway once a second until ctx ends; no URL = no guard.
func startBandGuard(ctx context.Context, url string) {
	if url == "" {
		return
	}

	client := http.Client{Timeout: 2 * time.Second}

	poll := func() {
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
		if err != nil {
			return
		}

		resp, err := client.Do(req)
		if err != nil {
			return
		}
		defer resp.Body.Close()

		var body struct {
			Radios map[string][]string `json:"radios"`
			MaxRf  map[string]int      `json:"max_rf"`
		}

		if resp.StatusCode != http.StatusOK || json.NewDecoder(http.MaxBytesReader(nil, resp.Body, 64<<10)).Decode(&body) != nil {
			return
		}

		norm := map[string][]string{}
		for h, ids := range body.Radios {
			norm[strings.ToLower(strings.TrimSpace(h))] = ids
		}

		caps := map[string]int{}
		for h, v := range body.MaxRf {
			caps[strings.ToLower(strings.TrimSpace(h))] = v
		}

		guard.setAll(norm, caps, time.Now())
	}

	go func() {
		t := time.NewTicker(time.Second)
		defer t.Stop()

		for {
			poll()

			select {
			case <-ctx.Done():
				return
			case <-t.C:
			}
		}
	}()

	log.Printf("[yc] band guard from %s", url)
}

// guardedBands returns the bands this radio must keep off right now (nil = none or unknown).
func (g *bandGuard) guardedBands(radioAddr string, now time.Time) []bandRange {
	host, _, err := net.SplitHostPort(radioAddr)
	if err != nil {
		host = radioAddr
	}

	g.mu.Lock()
	defer g.mu.Unlock()

	if now.Sub(g.at) > guardStale {
		return nil
	}

	var out []bandRange

	for _, id := range g.blocked[strings.ToLower(host)] {
		for _, b := range hamBands {
			if b.id == id {
				out = append(out, b)
			}
		}
	}

	return out
}

func inRanges(bands []bandRange, mhz float64) string {
	for _, b := range bands {
		if mhz >= b.low && mhz <= b.top {
			return b.id
		}
	}

	return ""
}

// sliceFreq returns a slice's last reported frequency, or 0.
func (t *sliceTracker) sliceFreq(id string) float64 {
	t.mu.Lock()
	defer t.mu.Unlock()

	if s := t.slices[id]; s != nil {
		return s.freq
	}

	return 0
}

// guardRefuses decides one command against the guarded bands. txFreq is the transmit
// frequency as it will be once the earlier commands of the same batch have run.
func guardRefuses(words []string, bands []bandRange, slices *sliceTracker, txFreq *float64) string {
	// Tuning into a guarded band is refused outright (also while keyed).
	if len(words) >= 4 && words[0] == "slice" && words[1] == "tune" {
		if f, err := strconv.ParseFloat(words[3], 64); err == nil {
			if id := inRanges(bands, f); id != "" {
				return id
			}
			if slices.sliceFreq(words[2]) == *txFreq || *txFreq == 0 {
				*txFreq = f
			}
		}
	}

	for _, kv := range words {
		key, val, ok := strings.Cut(kv, "=")
		if !ok {
			continue
		}

		switch key {
		case "freq", "rf_frequency":
			if words[0] == "slice" || words[0] == "display" {
				if f, err := strconv.ParseFloat(val, 64); err == nil {
					if id := inRanges(bands, f); id != "" {
						return id
					}
				}
			}
		case "tx":
			// Moving transmit to a slice that sits on a guarded band.
			if val == "1" && len(words) >= 3 && words[0] == "slice" && words[1] == "set" {
				f := slices.sliceFreq(words[2])
				if id := inRanges(bands, f); id != "" {
					return id
				}
				if f > 0 {
					*txFreq = f
				}
			}
		}
	}

	if keysTransmitter(words) {
		return inRanges(bands, *txFreq)
	}

	return ""
}

// filterGuardCommands blocks commands that would transmit on, or tune into, a guarded band.
func filterGuardCommands(data []byte, radioAddr string, slices *sliceTracker, now time.Time, onBlocked func(cmd, band string)) []byte {
	bands := guard.guardedBands(radioAddr, now)
	if len(bands) == 0 {
		return data
	}

	txFreq := slices.txFreq()
	lines := strings.SplitAfter(string(data), "\n")
	changed := false

	for i, line := range lines {
		body := strings.TrimRight(line, "\r\n")

		m := reCommandLine.FindStringSubmatch(body)
		if m == nil {
			continue
		}

		band := guardRefuses(strings.Fields(strings.ToLower(m[2])), bands, slices, &txFreq)
		if band == "" {
			continue
		}

		if onBlocked != nil {
			onBlocked(m[2], band)
		}

		lines[i] = m[1] + "yc_blocked_band_guard" + line[len(body):]
		changed = true
	}

	if !changed {
		return data
	}

	return []byte(strings.Join(lines, ""))
}

// capRfPower lowers "transmit set rfpower=/tunepower=" above maxRf to maxRf (maxRf < 0: no cap).
// The command keeps its sequence number, so the client gets its reply and its slider follows
// the radio's report.
func capRfPower(data []byte, maxRf int, onCapped func(cmd string, maxRf int)) []byte {
	if maxRf < 0 {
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

		words := strings.Fields(m[2])
		if len(words) < 3 || !strings.EqualFold(words[0], "transmit") || !strings.EqualFold(words[1], "set") {
			continue
		}

		hit := false

		for j, kv := range words[2:] {
			key, val, ok := strings.Cut(kv, "=")
			if !ok {
				continue
			}

			k := strings.ToLower(key)
			if k != "rfpower" && k != "tunepower" {
				continue
			}

			if n, err := strconv.Atoi(val); err != nil || n > maxRf {
				words[j+2] = key + "=" + strconv.Itoa(maxRf)
				hit = true
			}
		}

		if !hit {
			continue
		}

		if onCapped != nil {
			onCapped(m[2], maxRf)
		}

		lines[i] = m[1] + strings.Join(words, " ") + line[len(body):]
		changed = true
	}

	if !changed {
		return data
	}

	return []byte(strings.Join(lines, ""))
}
