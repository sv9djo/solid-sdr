package rtc

import (
	"testing"
	"time"
)

func TestBandGuard(t *testing.T) {
	now := time.Now()
	guard.set(map[string][]string{"10.0.0.5": {"20"}}, now)
	defer guard.set(nil, time.Time{})

	sl := newSliceTracker()
	sl.observe("S1A|slice 0 RF_frequency=14.025000 tx=1 mode=CW")

	in := []byte("C1|xmit 1\nC2|slice tune 0 7.030\nC3|cwx send \"TEST\"\n")
	out := string(filterGuardCommands(in, "10.0.0.5:4992", sl, now, nil))
	// Keying on the guarded band is refused; tuning the TX slice away in the same batch frees the CW after it.
	want := "C1|yc_blocked_band_guard\nC2|slice tune 0 7.030\nC3|cwx send \"TEST\"\n"
	if out != want {
		t.Fatalf("guarded band: got %q", out)
	}
	sl2 := newSliceTracker()
	sl2.observe("S1A|slice 0 RF_frequency=14.025000 tx=1 mode=CW")
	both := []byte("C1|xmit 1\nC3|cwx send \"TEST\"\n")
	if got := string(filterGuardCommands(both, "10.0.0.5:4992", sl2, now, nil)); got != "C1|yc_blocked_band_guard\nC3|yc_blocked_band_guard\n" {
		t.Fatalf("keying on guarded band: got %q", got)
	}

	// Another radio, another band, or an old answer: nothing is blocked.
	if got := string(filterGuardCommands(in, "10.0.0.6:4992", sl, now, nil)); got != string(in) {
		t.Fatalf("other radio blocked: %q", got)
	}
	if got := string(filterGuardCommands(in, "10.0.0.5:4992", sl, now.Add(6*time.Second), nil)); got != string(in) {
		t.Fatalf("stale guard blocked: %q", got)
	}
	sl.observe("S1A|slice 0 RF_frequency=7.025000")
	if got := string(filterGuardCommands(in, "10.0.0.5:4992", sl, now, nil)); got != string(in) {
		t.Fatalf("other band blocked: %q", got)
	}

	// Tuning into the band, in the same batch as keying or while keyed, is refused.
	sl.observe("S1A|slice 1 RF_frequency=14.100000 tx=0")
	cases := map[string]string{
		"C1|slice tune 0 14.025\nC2|xmit 1\n": "C1|yc_blocked_band_guard\nC2|xmit 1\n",
		"C1|slice set 0 freq=14.025\n":        "C1|yc_blocked_band_guard\n",
		"C1|slice set 1 tx=1\nC2|xmit 1\n":    "C1|yc_blocked_band_guard\nC2|xmit 1\n", // TX stays on slice 0 (7.025)
		"C1|slice create freq=14.2\n":         "C1|yc_blocked_band_guard\n",
		"C1|slice tune 0 7.030\nC2|xmit 1\n":  "C1|slice tune 0 7.030\nC2|xmit 1\n",
	}
	for in, want := range cases {
		if got := string(filterGuardCommands([]byte(in), "10.0.0.5:4992", sl, now, nil)); got != want {
			t.Fatalf("%q: got %q, want %q", in, got, want)
		}
	}
}

func TestRfPowerCap(t *testing.T) {
	now := time.Now()
	guard.setAll(nil, map[string]int{"10.0.0.5": 30}, now)
	defer guard.set(nil, time.Time{})

	if c := guard.maxRfPower("10.0.0.5:4992", now); c != 30 {
		t.Fatalf("cap %d", c)
	}
	if c := guard.maxRfPower("10.0.0.6:4992", now); c != -1 {
		t.Fatalf("other radio cap %d", c)
	}
	if c := guard.maxRfPower("10.0.0.5:4992", now.Add(6*time.Second)); c != -1 {
		t.Fatalf("stale cap %d", c)
	}

	in := "C1|transmit set rfpower=100\nC2|transmit set rfpower=20\nC3|transmit set tunepower=50 am_carrier=10\nC4|slice tune 0 7.0\nC5|transmit set rfpower=x\r\n"
	want := "C1|transmit set rfpower=30\nC2|transmit set rfpower=20\nC3|transmit set tunepower=30 am_carrier=10\nC4|slice tune 0 7.0\nC5|transmit set rfpower=30\r\n"
	if got := string(capRfPower([]byte(in), 30, nil)); got != want {
		t.Fatalf("got %q", got)
	}
	if got := string(capRfPower([]byte(in), -1, nil)); got != in {
		t.Fatalf("no cap changed %q", got)
	}
}
