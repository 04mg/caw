package quota

type Quota struct {
	Used      float64 `json:"used"`
	Limit     float64 `json:"limit"`
	Unit      string  `json:"unit,omitempty"`      // "" | "percentage" | "credits" | "count"
	ResetTime string  `json:"resetTime,omitempty"` // ISO 8601 timestamp
}

type QuotaItem struct {
	Name        string  `json:"name"`
	Label       string  `json:"label"`
	Description string  `json:"description"`
	Used        float64 `json:"used"`
	Limit       float64 `json:"limit"`
	Unit        string  `json:"unit,omitempty"`
	ResetTime   string  `json:"resetTime,omitempty"`
}

type QuotaGroup struct {
	Name        string      `json:"name"`
	Description string      `json:"description"`
	Items       []QuotaItem `json:"items"`
}

type QuotaResponse struct {
	FiveHour Quota        `json:"fiveHour"`
	Weekly   Quota        `json:"weekly"`
	Monthly  Quota        `json:"monthly"`
	Groups   []QuotaGroup `json:"groups,omitempty"`
}

type ProviderResponse struct {
	Data     *QuotaResponse          `json:"data,omitempty"`
	Error    string                  `json:"error,omitempty"`
	Accounts []NamedProviderResponse `json:"accounts,omitempty"`
}

type NamedProviderResponse struct {
	ID    string         `json:"id"`
	Name  string         `json:"name"`
	Data  *QuotaResponse `json:"data,omitempty"`
	Error string         `json:"error,omitempty"`
}

type QuotaProvider interface {
	GetQuotas(config map[string]string) (*QuotaResponse, error)
}

type LoginImporter interface {
	ImportLogin() (map[string]string, error)
}

// LocalLoginDetector is implemented by providers that can fall back to a CLI
// login stored on this machine when an account has no configuration.
type LocalLoginDetector interface {
	HasLocalLogin() bool
}

var registry = make(map[string]QuotaProvider)

func RegisterProvider(name string, provider QuotaProvider) {
	registry[name] = provider
}
