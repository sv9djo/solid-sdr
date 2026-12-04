package rtc

import (
	"net/http"
	"testing"
)

func TestRestrictedRole(t *testing.T) {
	cases := []struct {
		values  []string
		require bool
		want    bool
	}{
		{nil, false, false},
		{nil, true, true},
		{[]string{"admin"}, true, false},
		{[]string{"Admin"}, true, false},
		{[]string{"operator"}, true, true},
		{[]string{"operator"}, false, true},
	}
	for _, c := range cases {
		if got := restrictedRole(c.values, c.require); got != c.want {
			t.Errorf("values=%v require=%v: got %v want %v", c.values, c.require, got, c.want)
		}
	}
}

func TestOperatorMayRun(t *testing.T) {
	cases := map[string]bool{
		"slice tune 0 14.074":                          true,
		"transmit set rfpower=50":                      true,
		"cwx send \"CQ TEST\"":                         true,
		"profile global load \"Contest\"":              false,
		"memory apply 3":                               true,
		"client gui":                                   true,
		"client disconnect":                            true,
		"radio set binaural_rx=1":                      true,
		"radio filename":                               true,
		"radio reboot":                                 false,
		"RADIO  REBOOT":                                false,
		"radio name Shack":                             false,
		"radio callsign SV9ABC":                        false,
		"radio static_net_params ip=10.0.0.2":          false,
		"radio set cal_freq=15.0":                      false,
		"radio set binaural_rx=1 cal_freq=15.0":        false,
		"license refresh":                              false,
		"file upload 1000 update":                      false,
		"waveform uninstall FreeDV":                    false,
		"interlock tx1_delay=0":                        false,
		"interlock tx_delay=30":                        true,
		"interlock tx_delay=100":                       true,
		"interlock tx_delay=0":                         false,
		"interlock tx_delay=29":                        false,
		"interlock tx_delay=500":                       false,
		"interlock tx_delay=30 tx1_delay=0":            false,
		"profile global save \"x\"":                    false,
		"profile transmit delete \"x\"":                false,
		"memory remove 3":                              false,
		"client disconnect 0x12345678":                 false,
		"transmit set max_power_level=100":             false,
		"xvtr create":                                  false,
		"transmit set rfpower=40 max_power_level=100":  false,
		"profile cw load \"Contest\"":                  true,
		"profile cw save \"x\"":                        false,
		"profile cw create \"x\"":                      false,
		"profile cw delete \"x\"":                      false,
		"profile cw reset \"x\"":                       false,
		"ntp_sources create id=1 address=pool.ntp.org": false,
		"ntp_sources disable id=1":                     false,
		"sub ntp_sources all":                          true,
		"preset apply id=2":                            false,
		"sub preset all":                               true,
		"transmit set ptt_mic_override=1":              false,
		"interlock band 1 tune_tx_suppress=0":          false,
		"radio set debug_fake_pa_swr_fault=1":          false,
		"autodx 0 enable 1":                            false,
		"AUTODX 0 ENABLE 1":                            false,
		"autodx 0 detect SV9ABC":                       false,
		"autodx 0 trigger either":                      false,
		"autodx 0 tx_delay_ms 200":                     false,
		"autodx 0 exchange \"5NN 20\"":                 false,
		"autodx 0 enable 0":                            true,
		"autodx 0 enable 0 detect SV9ABC":              false,
		"sub autodx all":                               true,
	}
	for cmd, want := range cases {
		if got := operatorMayRun(cmd); got != want {
			t.Errorf("%q: got %v want %v", cmd, got, want)
		}
	}
}

func TestFilterOperatorCommands(t *testing.T) {
	var blocked []string
	in := "C12|slice tune 0 7.030\nC13|radio reboot\nCD14|license refresh\r\n"
	got := string(filterOperatorCommands([]byte(in), fullLimits, func(c string) { blocked = append(blocked, c) }))
	want := "C12|slice tune 0 7.030\nC13|yc_blocked_for_operators\nCD14|yc_blocked_for_operators\r\n"
	if got != want {
		t.Errorf("got %q want %q", got, want)
	}
	if len(blocked) != 2 {
		t.Errorf("blocked %v", blocked)
	}

	ok := []byte("C1|info\n")
	if string(filterOperatorCommands(ok, fullLimits, nil)) != "C1|info\n" {
		t.Error("allowed command changed")
	}
}

func TestLimitedOperator(t *testing.T) {
	cases := map[string][2]bool{ // command: {power user, limited user}
		"mic input PC":                       {true, true},
		"mic input MIC":                      {true, false},
		"mic input BAL":                      {true, false},
		"profile tx load \"Default\"":        {true, true},
		"profile tx load Default":            {true, true},
		"profile tx load \"SSB Loud\"":       {false, false},
		"profile transmit load x":            {false, false},
		"profile global load \"Contest\"":    {false, false},
		"profile mic load \"YC-Session\"":    {true, true},
		"profile mic load \"YC\x7fSession\"": {false, false},
		"profile mic load \"Contest\"":       {false, false},
		"profile mic load \"Station\"":       {true, true},
		"slice tune 0 14.074":                {true, true},
	}
	for cmd, want := range cases {
		power := fullLimits
		power.stationMic = "station"
		if got := operatorMayRunAs(cmd, power); got != want[0] {
			t.Errorf("power %q: got %v", cmd, got)
		}
		if got := operatorMayRunAs(cmd, operatorLimits{txProfile: "default", micProfile: "yc-session", stationMic: "station", minTxDelay: 30}); got != want[1] {
			t.Errorf("limited %q: got %v", cmd, got)
		}
	}
}

func TestOperatorLimitsFromGateway(t *testing.T) {
	h := http.Header{}
	h.Set(txProfileHeader, "SSB Remote")
	h.Set(txDelayHeader, "80")
	l := parseOperatorLimits(h)
	if l.power || l.txProfile != "ssb remote" || l.minTxDelay != 80 {
		t.Fatalf("limits %+v", l)
	}
	for cmd, want := range map[string]bool{
		"profile tx load \"SSB\x7fRemote\"": true,
		"profile tx load \"Default\"":       false,
		"interlock tx_delay=30":             false,
		"interlock tx_delay=80":             true,
	} {
		if got := operatorMayRunAs(cmd, l); got != want {
			t.Errorf("%q: got %v", cmd, got)
		}
	}
	h.Set(powerHeader, "1")
	h.Set(txDelayHeader, "0")
	if l := parseOperatorLimits(h); !l.power || l.minTxDelay != 30 {
		t.Fatalf("limits %+v", l)
	}
}

func TestStationMicProfile(t *testing.T) {
	sl := newSliceTracker()
	sl.observe("S1A|profile mic list=Default^Station\x7fMic^YC-Session^")
	sl.observe("S1A|profile mic current=Station\x7fMic")
	sl.observe("S1A|profile mic current=YC-Session")
	if got := sl.stationMicProfile(); got != "station mic" {
		t.Fatalf("station mic %q", got)
	}
	lim := operatorLimits{txProfile: "default", micProfile: "yc-session", stationMic: sl.stationMicProfile(), minTxDelay: 30}
	if !operatorMayRunAs("profile mic load \"Station\x7fMic\"", lim) || operatorMayRunAs("profile mic load Default", lim) {
		t.Fatal("station MIC profile rules")
	}
	h := http.Header{}
	h.Set(micProfileHeader, "My Session")
	if l := parseOperatorLimits(h); l.micProfile != "my session" {
		t.Fatalf("mic profile %q", l.micProfile)
	}
}

func TestAtuStaysOff(t *testing.T) {
	cases := map[string]bool{
		"atu start":                   true,
		"ATU start":                   true,
		"atu set memories_enabled=1":  true,
		"atu set memories_enabled=on": true,
		"atu set memories_enabled=0":  false,
		"atu bypass":                  false,
		"sub atu all":                 false,
		"slice tune 0 14.074":         false,
		"transmit set rfpower=50":     false,
	}
	for cmd, want := range cases {
		if got := atuRefused(cmd); got != want {
			t.Errorf("%q: got %v want %v", cmd, got, want)
		}
	}

	in := "C1|atu start\nC2|slice tune 0 7.010\nC3|atu set memories_enabled=1\r\nC4|atu bypass\n"
	out := string(filterAtuCommands([]byte(in), nil))
	want := "C1|yc_blocked_atu_off\nC2|slice tune 0 7.010\nC3|yc_blocked_atu_off\r\nC4|atu bypass\n"
	if out != want {
		t.Errorf("filter: got %q want %q", out, want)
	}
}

func TestDaxNeverInVoiceModes(t *testing.T) {
	tr := newSliceTracker()
	tr.observe("S1|slice 0 RF_frequency=14.200000 mode=USB tx=1")
	tr.observe("S1|slice 1 RF_frequency=14.074000 mode=DIGU tx=0")

	in := "C1|transmit set dax=1\nC2|transmit set dax=0\nC3|slice set 0 mode=DIGU\nC4|transmit set dax=1\n"
	out := string(filterDaxCommands([]byte(in), tr, nil))
	want := "C1|yc_blocked_dax_voice\nC2|transmit set dax=0\nC3|slice set 0 mode=DIGU\nC4|transmit set dax=1\n"
	if out != want {
		t.Errorf("USB: got %q want %q", out, want)
	}

	tr.observe("S1|slice 0 mode=DIGU")
	if out := string(filterDaxCommands([]byte("C5|transmit set dax=1\n"), tr, nil)); out != "C5|transmit set dax=1\n" {
		t.Errorf("DIGU: got %q", out)
	}

	tr.observe("S1|slice 0 mode=LSB")
	if out := string(filterDaxCommands([]byte("C6|transmit set rfpower=50 dax=on\n"), tr, nil)); out != "C6|yc_blocked_dax_voice\n" {
		t.Errorf("LSB: got %q", out)
	}

	if out := string(filterDaxCommands([]byte("C7|transmit set dax=1\n"), newSliceTracker(), nil)); out != "C7|transmit set dax=1\n" {
		t.Errorf("unknown mode: got %q", out)
	}

	tr.observe("S2|slice 1 mode=DIGU tx=1") // 11-09: another client's TX slice in LSB must not block this DIGU one
	if out := string(filterDaxCommands([]byte("C8|transmit set dax=1\n"), tr, nil)); out != "C8|transmit set dax=1\n" {
		t.Errorf("DIGU next to LSB: got %q", out)
	}
}
