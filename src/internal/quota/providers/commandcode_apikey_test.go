package providers

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
)

// withCommandCodeAPI points the provider at a fake API and an isolated auth
// file for the duration of a test.
func withCommandCodeAPI(t *testing.T, handler http.HandlerFunc, authJSON string) {
	t.Helper()
	srv := httptest.NewServer(handler)
	t.Cleanup(srv.Close)

	prevURL, prevPath := commandCodeAPIBaseURL, commandCodeAuthFilePath
	t.Cleanup(func() { commandCodeAPIBaseURL, commandCodeAuthFilePath = prevURL, prevPath })
	commandCodeAPIBaseURL = srv.URL

	authPath := filepath.Join(t.TempDir(), "auth.json")
	if authJSON != "" {
		if err := os.WriteFile(authPath, []byte(authJSON), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	commandCodeAuthFilePath = func() string { return authPath }
	t.Setenv("COMMAND_CODE_API_KEY", "")
}

func fakeCommandCodeAPI(t *testing.T, wantKey string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if got := r.Header.Get("Authorization"); got != "Bearer "+wantKey {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/alpha/whoami":
			if r.URL.Query().Get("limits") != "1" {
				t.Errorf("whoami without limits=1: %s", r.URL.RawQuery)
			}
			_, _ = w.Write([]byte(`{"user":{"userName":"u"},"org":{"id":"org_1"}}`))
		case "/alpha/billing/credits":
			if r.URL.Query().Get("orgId") != "org_1" {
				t.Errorf("credits orgId = %q", r.URL.Query().Get("orgId"))
			}
			_, _ = w.Write([]byte(`{"credits":{"monthlyCredits":21.5,"purchasedCredits":5,"freeCredits":0},
				"windowLimits":{"fiveHour":{"used":1.234,"cap":4,"resetAt":1764547200000,"exceeded":false},"weekly":false,"monthly":null}}`))
		case "/alpha/billing/subscriptions":
			_, _ = w.Write([]byte(`{"data":{"planId":"individual-pro-v1","status":"active",
				"currentPeriodStart":"2026-11-01T00:00:00.000Z","currentPeriodEnd":"2026-12-01T00:00:00.000Z"}}`))
		case "/alpha/usage/summary":
			if r.URL.Query().Get("since") != "2026-11-01T00:00:00.000Z" {
				t.Errorf("summary since = %q", r.URL.Query().Get("since"))
			}
			_, _ = w.Write([]byte(`{"totalCost":58.5,"requests":120}`))
		default:
			http.NotFound(w, r)
		}
	}
}

func TestCommandCodeQuotasFromLocalCLILogin(t *testing.T) {
	withCommandCodeAPI(t, fakeCommandCodeAPI(t, "user_key"), `{"apiKey":"user_key","userName":"u"}`)

	p := &CommandCodeProvider{}
	if !p.HasLocalLogin() {
		t.Fatal("HasLocalLogin = false, want true with auth.json present")
	}
	res, err := p.GetQuotas(map[string]string{})
	if err != nil {
		t.Fatalf("GetQuotas: %v", err)
	}

	if res.FiveHour.Used != 30.9 || res.FiveHour.Limit != 100 || res.FiveHour.Unit != "percentage" || res.FiveHour.ResetTime != "2025-12-01T00:00:00Z" {
		t.Errorf("FiveHour = %+v", res.FiveHour)
	}
	if res.Weekly.Limit != 0 {
		t.Errorf("Weekly = %+v, want empty for untracked window", res.Weekly)
	}
	// Pro v1 plan: 80 monthly credits, 21.5 left, plus 5 purchased.
	if res.Monthly.Limit != 100 || res.Monthly.Used != 68.8 || res.Monthly.Unit != "percentage" || res.Monthly.ResetTime != "2026-12-01T00:00:00Z" {
		t.Errorf("Monthly = %+v, want 68.8%% (58.5 of 85)", res.Monthly)
	}
	if len(res.Groups) != 1 || len(res.Groups[0].Items) != 2 {
		t.Fatalf("Groups = %+v", res.Groups)
	}
	if it := res.Groups[0].Items[0]; it.Name != "monthly" || it.Used != 58.5 || it.Limit != 80 {
		t.Errorf("monthly item = %+v", it)
	}
	if it := res.Groups[0].Items[1]; it.Name != "purchased" || it.Limit != 5 {
		t.Errorf("purchased item = %+v", it)
	}
}

func TestCommandCodeImportedKeyFallsBackToLiveLogin(t *testing.T) {
	withCommandCodeAPI(t, fakeCommandCodeAPI(t, "fresh_key"), `{"apiKey":"fresh_key"}`)

	res, err := (&CommandCodeProvider{}).GetQuotas(map[string]string{"apiKey": "stale_key"})
	if err != nil {
		t.Fatalf("GetQuotas with stale imported key: %v", err)
	}
	if res.Monthly.Limit != 100 || res.Monthly.Used != 68.8 {
		t.Errorf("Monthly = %+v", res.Monthly)
	}
}

func TestCommandCodeEnvKeyWinsOverAuthFile(t *testing.T) {
	withCommandCodeAPI(t, fakeCommandCodeAPI(t, "env_key"), `{"apiKey":"file_key"}`)
	t.Setenv("COMMAND_CODE_API_KEY", "env_key")

	cfg, err := (&CommandCodeProvider{}).ImportLogin()
	if err != nil {
		t.Fatalf("ImportLogin: %v", err)
	}
	if cfg["apiKey"] != "env_key" || cfg["importedAt"] == "" {
		t.Errorf("ImportLogin config = %v", cfg)
	}
}

func TestCommandCodeWithoutLoginOrConfig(t *testing.T) {
	withCommandCodeAPI(t, fakeCommandCodeAPI(t, "x"), "")

	p := &CommandCodeProvider{}
	if p.HasLocalLogin() {
		t.Fatal("HasLocalLogin = true without auth file or env")
	}
	if _, err := p.GetQuotas(map[string]string{}); err == nil {
		t.Fatal("GetQuotas succeeded without any credentials")
	}
}

func TestCommandCodeUnknownPlanUsesSpentPlusRemaining(t *testing.T) {
	credits := &commandCodeCreditsResponse{Credits: commandCodeCredits{MonthlyCredits: 3, FreeCredits: 1}}
	res := mapCommandCodeUsage(credits, &commandCodeSubscription{}, &commandCodeUsageSummary{TotalCost: 6})
	if res.Monthly.Limit != 100 || res.Monthly.Used != 60 {
		t.Errorf("Monthly = %+v, want 60%% (6 of 10)", res.Monthly)
	}
}

func TestCommandCodePlanPrefixMatch(t *testing.T) {
	for id, want := range map[string]float64{
		"individual-pro-v1-annual": 80,
		"individual_pro":           30,
		"individual-goat":          70,
		"teams-pro-yearly":         40,
	} {
		got, ok := commandCodePlanMonthlyCredits(id)
		if !ok || got != want {
			t.Errorf("plan %q = %v,%v want %v", id, got, ok, want)
		}
	}
	if _, ok := commandCodePlanMonthlyCredits("enterprise"); ok {
		t.Error("unknown plan matched")
	}
}

func TestCommandCodeKnownPlanWithoutExtraCreditsHasNoDuplicateItem(t *testing.T) {
	credits := &commandCodeCreditsResponse{Credits: commandCodeCredits{MonthlyCredits: 21.5}}
	sub := &commandCodeSubscription{Data: &struct {
		PlanID             string `json:"planId"`
		Status             string `json:"status"`
		CurrentPeriodEnd   string `json:"currentPeriodEnd"`
		CurrentPeriodStart string `json:"currentPeriodStart"`
	}{PlanID: "individual-pro-v1", Status: "active"}}
	res := mapCommandCodeUsage(credits, sub, &commandCodeUsageSummary{TotalCost: 58.5})
	if res.Monthly.Limit != 100 || res.Monthly.Used != 73.1 {
		t.Errorf("Monthly = %+v, want 73.1%% (58.5 of 80)", res.Monthly)
	}
	if len(res.Groups) != 0 {
		t.Errorf("Groups = %+v, want none (would duplicate Monthly)", res.Groups)
	}
}
