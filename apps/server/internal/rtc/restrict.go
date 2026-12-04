package rtc

import (
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"sync"
)

// roleHeader is set by the Youth Console gateway: "admin" may send any radio
// command; any other role gets the operator restrictions below.
const roleHeader = "X-YC-Role"

// powerHeader is "1" for admins and QRO operators: they may pick the mic input
// and TX profile themselves. Everyone else keeps mic input PC and the session
// TX profile (txProfileHeader, "Default" when missing), which the console sets
// when they take the radio. txDelayHeader is the admin's TX delay floor in ms.
const (
	powerHeader      = "X-YC-Power"
	txProfileHeader  = "X-YC-TX-Profile"
	txDelayHeader    = "X-YC-TX-Delay-Min"
	micProfileHeader = "X-YC-MIC-Profile"
)

// operatorLimits are the per-operator settings the command filter needs.
type operatorLimits struct {
	power      bool
	txProfile  string // lower case, spaces as spaces
	minTxDelay int    // ms an operator may not go below
	micProfile string // session MIC profile (lower case), the only MIC profile an operator loads
	stationMic string // the radio's MIC profile before the session (lower case): the console loads it back
}

func parseOperatorLimits(h http.Header) operatorLimits {
	l := operatorLimits{
		power:      strings.TrimSpace(h.Get(powerHeader)) == "1",
		txProfile:  strings.ToLower(strings.TrimSpace(h.Get(txProfileHeader))),
		minTxDelay: minOperatorTxDelayMs,
	}
	if l.txProfile == "" {
		l.txProfile = "default"
	}
	l.micProfile = strings.ToLower(strings.TrimSpace(h.Get(micProfileHeader)))
	if l.micProfile == "" {
		l.micProfile = "yc-session"
	}
	if n, err := strconv.Atoi(strings.TrimSpace(h.Get(txDelayHeader))); err == nil && n > l.minTxDelay && n <= maxOperatorTxDelayMs {
		l.minTxDelay = n
	}
	return l
}

// fullLimits is what admins and tests without a gateway get.
var fullLimits = operatorLimits{power: true, txProfile: "default", micProfile: "yc-session", minTxDelay: minOperatorTxDelayMs} //nolint:gochecknoglobals

func restrictedRole(values []string, require bool) bool {
	if len(values) == 0 {
		return require
	}

	return !strings.EqualFold(strings.TrimSpace(values[0]), "admin")
}

// Commands an operator may not send: they change station-wide settings, touch
// other clients, or could damage the radio or the amplifier. Matched on whole
// words at the start of the command.
var operatorDenied = []string{
	"radio reboot",
	"radio static_net_params",
	"radio name",
	"radio callsign",
	"radio oscillator",
	"radio pll_start",
	"radio gps",
	"radio screensaver",
	"license",
	"file",
	"waveform",
	"xvtr",
	"interlock",
	"profile global save",
	"profile global delete",
	"profile transmit create",
	"profile transmit delete",
	"profile transmit reset",
	"profile transmit save",
	"profile tx create",
	"profile tx delete",
	"profile tx reset",
	"profile tx save",
	"profile mic create",
	"profile mic delete",
	"profile mic reset",
	"profile mic save",
	// SolidSDR 0.5.0 / firmware 4.3: CW profiles, NTP sources and radio presets are the admin's
	// (a preset changes settings for the whole radio, like a global profile). Loading a CW
	// profile stays open.
	"profile cw create",
	"profile cw delete",
	"profile cw reset",
	"profile cw save",
	"ntp_sources",
	"preset",
	"profile autosave",
	"memory create",
	"memory remove",
	"memory set",
	"apd reset",
	"atu clear",
	"dvk remove",
	"dvk clear",
	"dvk upload",
}

// "transmit set" keys an operator may not change (the amplifier's drive limit).
var operatorTransmitDenied = map[string]bool{
	"max_power_level": true,
	// SolidSDR 0.5.0: "PTT Override" is the station's mic PTT wiring, not an operator choice.
	"ptt_mic_override": true,
}

// "radio set" changes radio-wide options; operators keep only these.
var operatorRadioSet = map[string]bool{
	"binaural_rx":               true,
	"tnf_enabled":               true,
	"low_latency_digital_modes": true,
	"rtty_mark_default":         true,
}

var reCommandLine = regexp.MustCompile(`^(C[A-Z]*\d+\|)(.*)$`)

// TX delay an operator may set: raising it protects the amplifier relays and
// keeps the first CW element; lowering or switching it off stays with the admin.
const minOperatorTxDelayMs, maxOperatorTxDelayMs = 30, 100

func operatorMayRun(cmd string) bool {
	return operatorMayRunAs(cmd, fullLimits)
}

// unquote strips the quotes and the 0x7f the radio uses for spaces in names.
func unquote(s string) string {
	return strings.ReplaceAll(strings.Trim(s, "\""), "\x7f", " ")
}

func operatorMayRunAs(cmd string, lim operatorLimits) bool {
	words := strings.Fields(strings.ToLower(cmd))
	if len(words) == 0 {
		return true
	}

	joined := strings.Join(words, " ")

	if len(words) == 2 && words[0] == "interlock" && strings.HasPrefix(words[1], "tx_delay=") {
		ms, err := strconv.Atoi(strings.TrimPrefix(words[1], "tx_delay="))

		return err == nil && ms >= lim.minTxDelay && ms <= maxOperatorTxDelayMs
	}

	if !lim.power && len(words) >= 3 && words[0] == "mic" && words[1] == "input" && words[2] != "pc" {
		return false
	}

	// 7.2.2: profiles are the admin's, for every operator (QRO too). The session TX profile stays;
	// a MIC profile can carry its own mic input, so only the session MIC profile and the radio's
	// own one (loaded back when the operator leaves) may be loaded; global profiles switch
	// antennas and bands for the whole radio.
	if len(words) >= 3 && words[0] == "profile" && words[2] == "load" {
		name := unquote(strings.Join(words[3:], " "))
		switch words[1] {
		case "tx", "transmit":
			return name == lim.txProfile
		case "mic":
			return name == lim.micProfile || (lim.stationMic != "" && name == lim.stationMic)
		case "global":
			return false
		}
	}
	for _, d := range operatorDenied {
		if joined == d || strings.HasPrefix(joined, d+" ") {
			return false
		}
	}

	// Auto DX (firmware 4.3) makes the radio call and answer a DX by itself: it transmits with
	// nobody at the key, past the console's TX limit, time slot and the RUN/INBAND lockout. Only
	// the admin may set it up or arm it; an operator may still disarm it ("enable 0").
	if len(words) >= 2 && words[0] == "autodx" {
		return len(words) == 4 && words[2] == "enable" && words[3] == "0"
	}

	// Disconnecting another client (e.g. the shack's SmartSDR).
	if len(words) >= 3 && words[0] == "client" && words[1] == "disconnect" {
		return false
	}

	if len(words) >= 3 && words[0] == "radio" && words[1] == "set" {
		for _, kv := range words[2:] {
			key, _, _ := strings.Cut(kv, "=")
			if !operatorRadioSet[key] {
				return false
			}
		}
	}

	if len(words) >= 3 && words[0] == "transmit" && words[1] == "set" {
		for _, kv := range words[2:] {
			key, _, _ := strings.Cut(kv, "=")
			if operatorTransmitDenied[key] {
				return false
			}
		}
	}

	return true
}

// atuRefused reports an ATU command nobody may send through the gateway (8.2.2): the station's
// radios keep the ATU and its memories off, for admins too. "atu bypass" and switching the
// memories off stay allowed.
func atuRefused(cmd string) bool {
	words := strings.Fields(strings.ToLower(cmd))
	if len(words) < 2 || words[0] != "atu" {
		return false
	}

	switch words[1] {
	case "start":
		return true
	case "set":
		for _, kv := range words[2:] {
			key, val, _ := strings.Cut(kv, "=")
			if key == "memories_enabled" && val != "0" && val != "false" && val != "off" {
				return true
			}
		}
	}

	return false
}

// filterAtuCommands rewrites refused ATU commands like filterOperatorCommands.
func filterAtuCommands(data []byte, onBlocked func(cmd string)) []byte {
	text := string(data)
	if !strings.Contains(strings.ToLower(text), "atu") {
		return data
	}

	lines := strings.SplitAfter(text, "\n")
	changed := false

	for i, line := range lines {
		body := strings.TrimRight(line, "\r\n")
		m := reCommandLine.FindStringSubmatch(body)
		if m == nil || !atuRefused(m[2]) {
			continue
		}

		if onBlocked != nil {
			onBlocked(m[2])
		}

		lines[i] = m[1] + "yc_blocked_atu_off" + line[len(body):]
		changed = true
	}

	if !changed {
		return data
	}

	return []byte(strings.Join(lines, ""))
}

// daxModes are the transmit slice modes in which DAX (transmit audio from the PC) may be on.
var daxModes = map[string]bool{"digu": true, "digl": true, "rtty": true} //nolint:gochecknoglobals

// daxRefused reports "transmit set dax=1" while the transmit slice is in SSB or another voice
// mode (11-09, George: DAX is never on in SSB, for every client, admins and phones too). An
// unknown mode (no slice reported yet) is let through; the console's own link still turns it off.
func daxRefused(words []string, txMode string) bool {
	if len(words) < 3 || words[0] != "transmit" || words[1] != "set" {
		return false
	}

	for _, kv := range words[2:] {
		key, val, _ := strings.Cut(kv, "=")
		if key == "dax" && val != "0" && val != "false" && val != "off" {
			return txMode != "" && !daxModes[txMode]
		}
	}

	return false
}

// filterDaxCommands rewrites refused DAX commands like filterOperatorCommands. A mode change of
// the transmit slice earlier in the same batch counts (DIGU then dax=1 is allowed).
func filterDaxCommands(data []byte, slices *sliceTracker, onBlocked func(cmd, mode string)) []byte {
	text := string(data)
	if !strings.Contains(strings.ToLower(text), "dax") {
		return data
	}

	txID, mode := slices.txSlice()
	mode = strings.ToLower(mode)
	lines := strings.SplitAfter(text, "\n")
	changed := false

	for i, line := range lines {
		body := strings.TrimRight(line, "\r\n")

		m := reCommandLine.FindStringSubmatch(body)
		if m == nil {
			continue
		}

		words := strings.Fields(strings.ToLower(m[2]))
		if len(words) >= 4 && words[0] == "slice" && words[1] == "set" && txID != "" && words[2] == txID {
			for _, kv := range words[3:] {
				if key, val, ok := strings.Cut(kv, "="); ok && key == "mode" {
					mode = val
				}
			}
		}

		if !daxRefused(words, mode) {
			continue
		}

		if onBlocked != nil {
			onBlocked(m[2], mode)
		}

		lines[i] = m[1] + "yc_blocked_dax_voice" + line[len(body):]
		changed = true
	}

	if !changed {
		return data
	}

	return []byte(strings.Join(lines, ""))
}

// filterOperatorCommands rewrites denied commands into one the radio rejects,
// so the client still gets a reply with the same sequence number.
func filterOperatorCommands(data []byte, lim operatorLimits, onBlocked func(cmd string)) []byte {
	text := string(data)
	lines := strings.SplitAfter(text, "\n")
	changed := false

	for i, line := range lines {
		body := strings.TrimRight(line, "\r\n")
		m := reCommandLine.FindStringSubmatch(body)
		if m == nil || operatorMayRunAs(m[2], lim) {
			continue
		}

		if onBlocked != nil {
			onBlocked(m[2])
		}

		lines[i] = m[1] + "yc_blocked_for_operators" + line[len(body):]
		changed = true
	}

	if !changed {
		return data
	}

	return []byte(strings.Join(lines, ""))
}

// lineBuffer joins command bytes from the browser into whole lines. Lines that
// are not "C<seq>|command" (or hide a carriage return inside) are dropped.
type lineBuffer struct {
	mu      sync.Mutex
	pending []byte
}

const maxPendingCommand = 64 << 10

func (b *lineBuffer) push(data []byte) []byte {
	b.mu.Lock()
	defer b.mu.Unlock()

	b.pending = append(b.pending, data...)

	cut := strings.LastIndexByte(string(b.pending), '\n')
	if cut < 0 {
		if len(b.pending) > maxPendingCommand {
			b.pending = nil
		}

		return nil
	}

	complete := string(b.pending[:cut+1])
	b.pending = append([]byte(nil), b.pending[cut+1:]...)

	var out strings.Builder

	for _, line := range strings.SplitAfter(complete, "\n") {
		body := strings.TrimSuffix(strings.TrimSuffix(line, "\n"), "\r")
		if body == "" || strings.ContainsAny(body, "\r\x00") || !reCommandLine.MatchString(body) {
			continue
		}

		out.WriteString(line)
	}

	return []byte(out.String())
}
