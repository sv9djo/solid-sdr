package rtc

import (
	"net"
	"strings"
)

// allowedRadiosHeader is set by the Youth Console gateway on each signaling
// socket. It lists the radio hosts this user may open ("*" = any).
const allowedRadiosHeader = "X-YC-Allowed-Radios"

type allowedRadios struct {
	enforce bool
	any     bool
	hosts   map[string]bool
}

func parseAllowedRadios(values []string, require bool) allowedRadios {
	a := allowedRadios{enforce: require || len(values) > 0, hosts: map[string]bool{}}

	for _, v := range values {
		for _, h := range strings.Split(v, ",") {
			h = strings.TrimSpace(h)
			if h == "*" {
				a.any = true
			} else if h != "" {
				a.hosts[strings.ToLower(h)] = true
			}
		}
	}

	return a
}

// permits reports whether addr ("host:port" from the data channel label) may be dialed.
func (a allowedRadios) permits(addr string) bool {
	if !a.enforce || a.any {
		return true
	}

	host, _, err := net.SplitHostPort(addr)
	if err != nil {
		host = addr
	}

	return a.hosts[strings.ToLower(host)]
}
