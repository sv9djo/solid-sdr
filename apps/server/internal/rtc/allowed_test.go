package rtc

import "testing"

func TestAllowedRadios(t *testing.T) {
	cases := []struct {
		values  []string
		require bool
		addr    string
		want    bool
	}{
		{nil, false, "10.0.0.5:4992", true},
		{nil, true, "10.0.0.5:4992", false},
		{[]string{""}, false, "10.0.0.5:4992", false},
		{[]string{"10.0.0.5"}, true, "10.0.0.5:4992", true},
		{[]string{"10.0.0.5"}, true, "10.0.0.6:4992", false},
		{[]string{"10.0.0.6, 10.0.0.5"}, true, "10.0.0.5:4993", true},
		{[]string{"*"}, true, "192.168.1.9:4992", true},
	}
	for _, c := range cases {
		got := parseAllowedRadios(c.values, c.require).permits(c.addr)
		if got != c.want {
			t.Errorf("values=%v require=%v addr=%s: got %v want %v", c.values, c.require, c.addr, got, c.want)
		}
	}
}
