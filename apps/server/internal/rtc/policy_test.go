package rtc

import (
	"net/http"
	"testing"
	"time"
)

func TestTxPolicy(t *testing.T) {
	h := http.Header{}
	h.Set(txHeader, "full")
	h.Set(bandsHeader, "40,20m")

	p := parseTxPolicy(h)
	sl := newSliceTracker()
	sl.observe("S1A|slice 0 RF_frequency=14.074000 tx=1 mode=USB")
	sl.observe("S1A|slice 1 RF_frequency=3.700000 tx=0")

	cases := map[string]bool{
		"xmit 1":                 true,
		"slice tune 1 3.6":       true, // listening elsewhere is fine without the lock
		"cwx send \"CQ\"":        true,
		"transmit set rfpower=5": true,
	}
	for cmd, want := range cases {
		if got, _ := p.policyAllows(cmd, sl); got != want {
			t.Errorf("%q: got %v want %v", cmd, got, want)
		}
	}

	// Move the transmitter to 80 m: keying is refused.
	sl.observe("S1A|slice 0 tx=0")
	sl.observe("S1A|slice 1 tx=1")
	for _, cmd := range []string{"xmit 1", "transmit tune 1", "cwx macro send 1", "dvk playback_start id=1", "transmit set vox_enable=1"} {
		if ok, _ := p.policyAllows(cmd, sl); ok {
			t.Errorf("%q allowed outside bands", cmd)
		}
	}
	if ok, _ := p.policyAllows("xmit 0", sl); !ok {
		t.Error("unkeying must always work")
	}

	// Band lock: no tuning outside 40/20 m.
	h.Set(bandLockHeader, "1")
	p = parseTxPolicy(h)
	for cmd, want := range map[string]bool{
		"slice tune 0 7.030 autopan=1":       true,
		"slice tune 0 3.550":                 false,
		"display pan set 0x40000000 band=20": true,
		"display pan set 0x40000000 band=80": false,
		"slice create freq=28.5":             false,
		"memory apply 3":                     false,
	} {
		if got, _ := p.policyAllows(cmd, sl); got != want {
			t.Errorf("locked %q: got %v want %v", cmd, got, want)
		}
	}
}

func TestRxOnly(t *testing.T) {
	h := http.Header{}
	h.Set(txHeader, "rx")
	p := parseTxPolicy(h)
	sl := newSliceTracker()
	sl.observe("S1A|slice 0 RF_frequency=14.074000 tx=1")
	if ok, _ := p.policyAllows("xmit 1", sl); ok {
		t.Error("RX only keyed the radio")
	}
	if ok, _ := p.policyAllows("slice tune 0 7.0", sl); !ok {
		t.Error("RX only may tune")
	}
	if (txPolicy{}).active() {
		t.Error("no headers = no policy")
	}
}

func TestLineBuffer(t *testing.T) {
	var b lineBuffer
	if out := b.push([]byte("C9|radio re")); len(out) != 0 {
		t.Fatalf("partial line passed: %q", out)
	}
	out := string(filterOperatorCommands(b.push([]byte("boot\nC10|info\n")), fullLimits, nil))
	if out != "C9|yc_blocked_for_operators\nC10|info\n" {
		t.Errorf("got %q", out)
	}
	if out := b.push([]byte("garbage\nC1|radio reboot\rC2|info\n")); len(out) != 0 {
		t.Errorf("bad lines passed: %q", out)
	}
}

func TestTxTracking(t *testing.T) {
	sl := newSliceTracker()
	got := make(chan [2]any, 1)
	sl.setOnTx(func(_ time.Time, _ float64, f float64, mode string) { got <- [2]any{f, mode} })
	sl.observe("S1A|slice 0 RF_frequency=7.030000 mode=CW tx=1")
	sl.observe("S1A|interlock tx_client_handle=0x1A state=TRANSMITTING source=SW")
	sl.observe("S1A|slice 0 RF_frequency=7.031000")
	sl.observe("S1A|interlock state=READY")
	r := <-got
	if r[0].(float64) != 7.03 || r[1].(string) != "CW" {
		t.Errorf("got %v", r)
	}
}

func TestBandLockSpots(t *testing.T) {
	h := http.Header{}
	h.Set(bandsHeader, "40,20")
	h.Set(bandLockHeader, "1")
	p := parseTxPolicy(h)
	tr := newSliceTracker()
	for cmd, want := range map[string]bool{
		"spot trigger 3 0x40000000":                  false,
		"spot add rx_freq=14.025000 callsign=SV1ABC": true,
		"spot add rx_freq=21.025000 callsign=SV1ABC": false,
		"spot set 3 rx_freq=28.4":                    false,
		"spot remove 3":                              true,
	} {
		if got, _ := p.policyAllows(cmd, tr); got != want {
			t.Errorf("%q: got %v", cmd, got)
		}
	}
}
