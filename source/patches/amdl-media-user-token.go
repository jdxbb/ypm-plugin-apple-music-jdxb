package api

import (
	"net/http"
	"strings"
)

// amdlMediaUserToken is a local addition (0.1.19 patch, not upstream) that
// exposes the media-user-token the native engine holds for the default
// account (or ?account=<id>), so the YesPlayMusic plugin can reuse the amdl
// device sign-in as its web session. Loopback API only; same trust model as
// the rest of /api/v1 (no auth, bound to 127.0.0.1).
func (s *Server) amdlMediaUserToken(w http.ResponseWriter, r *http.Request) {
	if s.tokens == nil {
		writeError(w, http.StatusServiceUnavailable, CodeWrapperUnavailable, "token provider is not available")
		return
	}
	accountID := strings.TrimSpace(r.URL.Query().Get("account"))
	if accountID == "" {
		accountID = s.tokens.DefaultAccount()
	}
	token := s.tokens.AccountContext(r.Context(), s.currentConfig(), accountID)
	if token.Value == "" {
		writeError(w, http.StatusNotFound, CodeAccountNotFound, "no media-user-token for account "+accountID+" (not signed in)")
		return
	}
	region := ""
	if list, err := s.accounts.List(r.Context()); err == nil {
		for _, a := range list {
			if a.ID == accountID {
				region = a.Region
				break
			}
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"token":   token.Value,
		"account": accountID,
		"region":  region,
		"source":  string(token.Source),
	})
}
