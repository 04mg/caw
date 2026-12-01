package providers

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/04mg/caw/internal/quota"
)

// commandCodeAPIBaseURL is the public Command Code API used by the CLI. It is
// a variable so tests can point it at a local server.
var commandCodeAPIBaseURL = "https://api.commandcode.ai"

// commandCodeAuthFilePath returns the path of the CLI's production auth file.
// It is a variable so tests can point it at a temporary file.
var commandCodeAuthFilePath = func() string {
	home, err := os.UserHomeDir()
	if err != nil {
		return ""
	}
	return filepath.Join(home, ".commandcode", "auth.json")
}

var errCommandCodeUnauthorized = errors.New("commandcode unauthorized (run `cmd login` again or re-import the login)")

// commandCodePlanCredits lists the monthly credits granted by each plan, as
// used by the Command Code CLI's /usage view. Plan ids are matched by prefix
// (longest first) so versioned ids like "individual-pro-v1-annual" resolve.
var commandCodePlanCredits = map[string]float64{
	"individual-go":       10,
	"individual-go-v1":    10,
	"individual-goat":     70,
	"individual-pro":      30,
	"individual-pro-v1":   80,
	"individual-provider": 15,
	"individual-max":      150,
	"individual-ultra":    300,
	"teams-pro":           40,
}

// readCommandCodeLocalAPIKey returns the API key of the Command Code CLI
// login on this machine: COMMAND_CODE_API_KEY first, then the apiKey field of
// ~/.commandcode/auth.json (the same order the CLI uses).
func readCommandCodeLocalAPIKey() (string, error) {
	if key := strings.TrimSpace(os.Getenv("COMMAND_CODE_API_KEY")); key != "" {
		return key, nil
	}
	path := commandCodeAuthFilePath()
	if path == "" {
		return "", fmt.Errorf("no Command Code login found; run `cmd login` in your terminal")
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return "", fmt.Errorf("no Command Code login found (~/.commandcode/auth.json); run `cmd login` in your terminal")
	}
	var auth struct {
		APIKey string `json:"apiKey"`
	}
	if err := json.Unmarshal(data, &auth); err != nil {
		return "", fmt.Errorf("failed to parse Command Code auth file: %w", err)
	}
	if key := strings.TrimSpace(auth.APIKey); key != "" {
		return key, nil
	}
	return "", fmt.Errorf("no API key in Command Code auth file; run `cmd login` in your terminal")
}

type commandCodeWhoami struct {
	Org *struct {
		ID string `json:"id"`
	} `json:"org"`
}

type commandCodeSubscription struct {
	Data *struct {
		PlanID             string `json:"planId"`
		Status             string `json:"status"`
		CurrentPeriodEnd   string `json:"currentPeriodEnd"`
		CurrentPeriodStart string `json:"currentPeriodStart"`
	} `json:"data"`
}

type commandCodeUsageSummary struct {
	TotalCost float64 `json:"totalCost"`
}

// commandCodeGet performs an authenticated GET against the public API and
// decodes the JSON response into out.
func commandCodeGet(client *http.Client, apiKey, endpoint string, params url.Values, out any) error {
	u := strings.TrimRight(commandCodeAPIBaseURL, "/") + endpoint
	if len(params) > 0 {
		u += "?" + params.Encode()
	}
	req, err := http.NewRequest("GET", u, nil)
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+apiKey)
	req.Header.Set("Accept", "application/json")

	resp, err := client.Do(req)
	if err != nil {
		return fmt.Errorf("commandcode request failed: %w", err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)

	if resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden {
		return errCommandCodeUnauthorized
	}
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("commandcode error: %s HTTP %d: %s", endpoint, resp.StatusCode, truncateBody(body, 400))
	}
	if err := json.Unmarshal(body, out); err != nil {
		return fmt.Errorf("failed to decode commandcode %s response: %w", endpoint, err)
	}
	return nil
}

// orgParams returns the orgId query parameter, omitted when unknown.
func orgParams(orgID string) url.Values {
	params := url.Values{}
	if orgID != "" {
		params.Set("orgId", orgID)
	}
	return params
}

// fetchCommandCodeQuotasWithAPIKey reproduces the CLI's /usage flow:
// whoami → (credits, subscription) in parallel → usage summary for the
// current billing period.
func fetchCommandCodeQuotasWithAPIKey(apiKey string) (*quota.QuotaResponse, error) {
	client := &http.Client{Timeout: 20 * time.Second}

	var who commandCodeWhoami
	if err := commandCodeGet(client, apiKey, "/alpha/whoami", url.Values{"limits": {"1"}}, &who); err != nil {
		if errors.Is(err, errCommandCodeUnauthorized) {
			return nil, err
		}
		// Like the CLI, carry on without an org id when whoami fails.
	}
	orgID := ""
	if who.Org != nil {
		orgID = who.Org.ID
	}

	var (
		credits    commandCodeCreditsResponse
		sub        commandCodeSubscription
		creditsErr error
		wg         sync.WaitGroup
	)
	wg.Add(2)
	go func() {
		defer wg.Done()
		creditsErr = commandCodeGet(client, apiKey, "/alpha/billing/credits", orgParams(orgID), &credits)
	}()
	go func() {
		defer wg.Done()
		// The subscription is optional (free accounts have none).
		_ = commandCodeGet(client, apiKey, "/alpha/billing/subscriptions", orgParams(orgID), &sub)
	}()
	wg.Wait()
	if creditsErr != nil {
		return nil, creditsErr
	}

	var summary commandCodeUsageSummary
	summaryParams := orgParams(orgID)
	if sub.Data != nil && sub.Data.CurrentPeriodStart != "" {
		summaryParams.Set("since", sub.Data.CurrentPeriodStart)
	}
	_ = commandCodeGet(client, apiKey, "/alpha/usage/summary", summaryParams, &summary)

	return mapCommandCodeUsage(&credits, &sub, &summary), nil
}

// commandCodePlanMonthlyCredits returns the monthly credits of planID, or
// ok=false when the plan is unknown.
func commandCodePlanMonthlyCredits(planID string) (float64, bool) {
	id := strings.ReplaceAll(strings.ToLower(planID), "_", "-")
	if id == "" {
		return 0, false
	}
	keys := make([]string, 0, len(commandCodePlanCredits))
	for k := range commandCodePlanCredits {
		keys = append(keys, k)
	}
	sort.Slice(keys, func(i, j int) bool { return len(keys[i]) > len(keys[j]) })
	for _, k := range keys {
		if strings.HasPrefix(id, k) {
			return commandCodePlanCredits[k], true
		}
	}
	return 0, false
}

// mapCommandCodeUsage turns the API responses into a QuotaResponse using the
// same arithmetic as the CLI's /usage view: the credit pool is the plan's
// monthly credits (or what is left of them, if larger) plus purchased and
// free credits; without an active known plan it is spent + remaining.
func mapCommandCodeUsage(credits *commandCodeCreditsResponse, sub *commandCodeSubscription, summary *commandCodeUsageSummary) *quota.QuotaResponse {
	res := &quota.QuotaResponse{}
	applyCommandCodeWindows(res, credits)

	monthly := math.Max(0, credits.Credits.MonthlyCredits)
	purchased := math.Max(0, credits.Credits.PurchasedCredits)
	free := math.Max(0, credits.Credits.FreeCredits)
	remaining := monthly + purchased + free
	spent := math.Max(0, summary.TotalCost)

	planCredits, planKnown := 0.0, false
	periodEnd := ""
	if sub.Data != nil {
		periodEnd = normalizeCommandCodeTime(sub.Data.CurrentPeriodEnd)
		if sub.Data.Status == "active" {
			planCredits, planKnown = commandCodePlanMonthlyCredits(sub.Data.PlanID)
		}
	}

	pool := spent + remaining
	if planKnown {
		pool = math.Max(planCredits, monthly) + purchased + free
	}
	if pool > 0 {
		res.Monthly = quota.Quota{
			Used:      creditsPercent(consumedFrom(remaining, pool), pool),
			Limit:     100,
			Unit:      "percentage",
			ResetTime: periodEnd,
		}
	}

	items := []quota.QuotaItem{}
	// With a known plan and no purchased/free credits the pool equals the plan
	// pool, so this item would repeat the top-level Monthly quota exactly.
	if planKnown && (purchased > 0 || free > 0) {
		planPool := math.Max(planCredits, monthly)
		items = append(items, quota.QuotaItem{
			Name:      "monthly",
			Label:     "Monthly Credits",
			Used:      consumedFrom(monthly, planPool),
			Limit:     roundCredits(planPool),
			Unit:      "currency",
			ResetTime: periodEnd,
		})
	} else if !planKnown && monthly > 0 {
		items = append(items, quota.QuotaItem{
			Name:        "monthly",
			Label:       "Monthly Credits",
			Description: "Remaining balance",
			Limit:       roundCredits(monthly),
			Unit:        "currency",
		})
	}
	if purchased > 0 {
		items = append(items, quota.QuotaItem{
			Name:        "purchased",
			Label:       "Purchased Credits",
			Description: "Remaining balance",
			Limit:       roundCredits(purchased),
			Unit:        "currency",
		})
	}
	if free > 0 {
		items = append(items, quota.QuotaItem{
			Name:        "free",
			Label:       "Free Credits",
			Description: "Remaining balance",
			Limit:       roundCredits(free),
			Unit:        "currency",
		})
	}
	if len(items) > 0 {
		res.Groups = []quota.QuotaGroup{{
			Name:        "Credits",
			Description: "Command Code credit balance",
			Items:       items,
		}}
	}
	return res
}

// normalizeCommandCodeTime returns ts as RFC 3339 when it parses, else "".
func normalizeCommandCodeTime(ts string) string {
	if ts == "" {
		return ""
	}
	for _, layout := range []string{time.RFC3339Nano, time.RFC3339} {
		if t, err := time.Parse(layout, ts); err == nil {
			return t.UTC().Format(time.RFC3339)
		}
	}
	return ""
}
