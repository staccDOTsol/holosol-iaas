// Package holosolx402 provides a zero-dependency drop-in http.RoundTripper for
// Holosol x402 v2 SuperRPC (Solana + all 13 EVM chains) compatible with go-ethereum
// ethclient, solana-go, and stock net/http clients.
package holosolx402

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"strings"
	"sync"
)

const (
	X402Version           = 2
	HeaderPaymentRequired = "PAYMENT-REQUIRED"
	HeaderPaymentSig      = "PAYMENT-SIGNATURE"
	HeaderPaymentResponse = "PAYMENT-RESPONSE"
	HeaderHolosolSession  = "X-Holosol-Session"

	DefaultUpstreamURL = "https://holosol.xyz"
	DefaultRPCURL      = "https://holosol.xyz/rpc"
	SolanaMainnetCAIP2 = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp"
	USDCSolanaMint     = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"
	DiscoveryMemo      = "holosol.xyz/.well-known/x402.json"

	PayAIFacilitatorURL         = "https://facilitator.payai.network"
	PayAIFeePayer               = "CjNFTjvBhbJJd2B5ePPMHRLx1ELZpa8dwQgGL727eKww"
	KobaruFacilitatorURL        = "https://facilitator.kobaru.io"
	KobaruFeePayer              = "DGPxUsg8CXEAaniz7Qo5jXJpn5oGGBtWKQGcF2Z9XjKi"
	UltravioletaFacilitatorURL  = "https://facilitator.ultravioletadao.xyz"
	UltravioletaFeePayer        = "F742C4VfFLQ9zRQyithoj5229ZgtX2WqKCSFKgH2EThq"
)

var EVMChains = map[string]uint64{
	"ethereum":  1,
	"base":      8453,
	"arbitrum":  42161,
	"optimism":  10,
	"polygon":   137,
	"avalanche": 43114,
	"bnb":       56,
	"monad":     143,
	"sei":       1329,
	"xlayer":    196,
	"hyperevm":  999,
	"elysium":   99901,
	"robinhood": 4663,
}

var evmAliases = map[string]string{
	"1": "ethereum", "eth": "ethereum", "8453": "base", "42161": "arbitrum", "arb": "arbitrum",
	"10": "optimism", "op": "optimism", "137": "polygon", "matic": "polygon",
	"43114": "avalanche", "avax": "avalanche", "56": "bnb", "bsc": "bnb",
	"143": "monad", "1329": "sei", "196": "xlayer", "999": "hyperevm",
	"99901": "elysium", "4663": "robinhood",
}

func EVMURL(chain string, baseURL ...string) (string, error) {
	k := strings.ToLower(strings.TrimSpace(chain))
	if _, ok := EVMChains[k]; !ok {
		if alias, found := evmAliases[k]; found {
			k = alias
		} else {
			return "", fmt.Errorf("unknown Holosol EVM chain %q", chain)
		}
	}
	origin := DefaultUpstreamURL
	if len(baseURL) > 0 && strings.TrimSpace(baseURL[0]) != "" {
		origin = strings.TrimRight(baseURL[0], "/")
	}
	return origin + "/evm/" + k, nil
}

type PaymentRequirements struct {
	Scheme            string         `json:"scheme"`
	Network           string         `json:"network"`
	Amount            string         `json:"amount"`
	Asset             string         `json:"asset"`
	PayTo             string         `json:"payTo"`
	MaxTimeoutSeconds int            `json:"maxTimeoutSeconds,omitempty"`
	Extra             map[string]any `json:"extra,omitempty"`
}

type PaymentRequired struct {
	X402Version int                   `json:"x402Version"`
	Error       string                `json:"error,omitempty"`
	Resource    map[string]any        `json:"resource,omitempty"`
	Accepts     []PaymentRequirements `json:"accepts"`
	Extensions  map[string]any        `json:"extensions,omitempty"`
}

type PaymentPayload struct {
	X402Version int                 `json:"x402Version"`
	Resource    map[string]any      `json:"resource,omitempty"`
	Accepted    PaymentRequirements `json:"accepted"`
	Payload     map[string]any      `json:"payload"`
	Extensions  map[string]any      `json:"extensions,omitempty"`
}

type SelectedRail struct {
	Accepted      PaymentRequirements
	FacilitatorID string
	FeePayer      string
	IncludeMemo   bool
	AmountAtomic  uint64
	ZeroSolGas    bool
}

type PayHandler func(req *PaymentRequired, selected SelectedRail) (*PaymentPayload, error)

func DecodeBase64JSON(b64 string, dst any) error {
	s := strings.TrimSpace(strings.NewReplacer("-", "+", "_", "/").Replace(b64))
	if mod := len(s) % 4; mod != 0 {
		s += strings.Repeat("=", 4-mod)
	}
	raw, err := base64.StdEncoding.DecodeString(s)
	if err != nil {
		return err
	}
	return json.Unmarshal(raw, dst)
}

func EncodeBase64JSON(v any) (string, error) {
	raw, err := json.Marshal(v)
	if err != nil {
		return "", err
	}
	return base64.StdEncoding.EncodeToString(raw), nil
}

func ParsePaymentRequired(h http.Header, body []byte) (*PaymentRequired, error) {
	if hdr := h.Get(HeaderPaymentRequired); hdr != "" {
		var pr PaymentRequired
		if err := DecodeBase64JSON(hdr, &pr); err != nil {
			return nil, err
		}
		return &pr, nil
	}
	if len(body) > 0 {
		var pr PaymentRequired
		if err := json.Unmarshal(body, &pr); err == nil && len(pr.Accepts) > 0 {
			return &pr, nil
		}
	}
	return nil, errors.New("HTTP 402 response missing PAYMENT-REQUIRED header and accepts[]")
}

func SelectSolanaUSDCRail(pr *PaymentRequired, facilitator string) (SelectedRail, error) {
	var base *PaymentRequirements
	for i := range pr.Accepts {
		a := &pr.Accepts[i]
		if a.Scheme == "exact" && a.Network == SolanaMainnetCAIP2 && a.Asset == USDCSolanaMint {
			base = a
			break
		}
	}
	if base == nil {
		return SelectedRail{}, errors.New("no Solana exact USDC rail in accepts[]")
	}

	extra := map[string]any{}
	for k, v := range base.Extra {
		extra[k] = v
	}
	fac := strings.ToLower(strings.TrimSpace(facilitator))
	if fac == "" || fac == "auto" {
		hint := strings.ToLower(fmt.Sprintf("%v %v", extra["facilitator"], extra["feePayer"]))
		switch {
		case strings.Contains(hint, "payai") || strings.Contains(hint, strings.ToLower(PayAIFeePayer)):
			fac = "payai"
		case strings.Contains(hint, "kobaru") || strings.Contains(hint, strings.ToLower(KobaruFeePayer)):
			fac = "kobaru"
		case strings.Contains(hint, "ultravioleta") || strings.Contains(hint, strings.ToLower(UltravioletaFeePayer)):
			fac = "ultravioleta"
		default:
			fac = "custom"
		}
	}

	var feePayer, facURL string
	var includeMemo bool
	switch fac {
	case "payai":
		feePayer, facURL, includeMemo = PayAIFeePayer, PayAIFacilitatorURL, true
	case "kobaru":
		feePayer, facURL, includeMemo = KobaruFeePayer, KobaruFacilitatorURL, false
	case "ultravioleta":
		feePayer, facURL, includeMemo = UltravioletaFeePayer, UltravioletaFacilitatorURL, true
	default:
		feePayer, _ = extra["feePayer"].(string)
		facURL, _ = extra["facilitator"].(string)
	}
	if feePayer != "" {
		extra["feePayer"] = feePayer
	}
	if facURL != "" {
		extra["facilitator"] = facURL
	}
	extra["symbol"] = "USDC"
	extra["decimals"] = 6

	amt, err := strconv.ParseUint(base.Amount, 10, 64)
	if err != nil || amt < 100 {
		amt = 100
	}
	accepted := *base
	accepted.Amount = strconv.FormatUint(amt, 10)
	accepted.Extra = extra

	return SelectedRail{
		Accepted:      accepted,
		FacilitatorID: fac,
		FeePayer:      feePayer,
		IncludeMemo:   includeMemo,
		AmountAtomic:  amt,
		ZeroSolGas:    feePayer != "",
	}, nil
}

// Transport implements http.RoundTripper with automatic HTTP 402 x402 v2 settlement & session reuse.
type Transport struct {
	Base         http.RoundTripper
	Facilitator  string
	PayHandler   PayHandler
	SimulateOnly bool

	mu           sync.RWMutex
	sessionToken string
}

func NewHTTPClient(t *Transport) *http.Client {
	return &http.Client{Transport: t}
}

func (t *Transport) HasSessionToken() bool {
	t.mu.RLock()
	defer t.mu.RUnlock()
	return t.sessionToken != ""
}

func (t *Transport) SetSessionToken(tok string) {
	t.mu.Lock()
	t.sessionToken = strings.TrimSpace(tok)
	t.mu.Unlock()
}

func (t *Transport) absorbSession(h http.Header) {
	if tok := strings.TrimSpace(h.Get(HeaderHolosolSession)); tok != "" {
		t.SetSessionToken(tok)
		return
	}
	if pr := h.Get(HeaderPaymentResponse); pr != "" {
		var decoded struct {
			SessionToken string `json:"sessionToken"`
		}
		if err := DecodeBase64JSON(pr, &decoded); err == nil && strings.TrimSpace(decoded.SessionToken) != "" {
			t.SetSessionToken(decoded.SessionToken)
		}
	}
}

func (t *Transport) RoundTrip(req *http.Request) (*http.Response, error) {
	base := t.Base
	if base == nil {
		base = http.DefaultTransport
	}

	var bodyBytes []byte
	if req.Body != nil {
		var err error
		bodyBytes, err = io.ReadAll(req.Body)
		_ = req.Body.Close()
		if err != nil {
			return nil, err
		}
	}

	cloneReq := func(extraHeaders map[string]string, includeSession bool) *http.Request {
		r := req.Clone(req.Context())
		if bodyBytes != nil {
			r.Body = io.NopCloser(bytes.NewReader(bodyBytes))
			r.ContentLength = int64(len(bodyBytes))
		}
		if includeSession {
			t.mu.RLock()
			tok := t.sessionToken
			t.mu.RUnlock()
			if tok != "" {
				if r.Header.Get(HeaderHolosolSession) == "" {
					r.Header.Set(HeaderHolosolSession, tok)
				}
				if r.Header.Get("Authorization") == "" && r.Header.Get("X-API-Key") == "" {
					r.Header.Set("Authorization", "Bearer "+tok)
				}
			}
		}
		for k, v := range extraHeaders {
			r.Header.Set(k, v)
		}
		return r
	}

	resp, err := base.RoundTrip(cloneReq(nil, true))
	if err != nil {
		return nil, err
	}
	t.absorbSession(resp.Header)
	if resp.StatusCode != http.StatusPaymentRequired {
		return resp, nil
	}

	t.SetSessionToken("")
	raw402, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()

	pr, err := ParsePaymentRequired(resp.Header, raw402)
	if err != nil {
		return nil, err
	}
	selected, err := SelectSolanaUSDCRail(pr, t.Facilitator)
	if err != nil {
		return nil, err
	}
	if t.SimulateOnly {
		resp.Body = io.NopCloser(bytes.NewReader(raw402))
		return resp, nil
	}
	if t.PayHandler == nil {
		return nil, fmt.Errorf("HTTP 402 received (%s, %d micro-USDC) without PayHandler", selected.FacilitatorID, selected.AmountAtomic)
	}

	payload, err := t.PayHandler(pr, selected)
	if err != nil {
		return nil, err
	}
	if payload.Extensions == nil && pr.Extensions != nil {
		if bazaar, ok := pr.Extensions["bazaar"]; ok {
			payload.Extensions = map[string]any{"bazaar": bazaar}
		}
	}
	sigHdr, err := EncodeBase64JSON(payload)
	if err != nil {
		return nil, err
	}

	retryResp, err := base.RoundTrip(cloneReq(map[string]string{HeaderPaymentSig: sigHdr}, false))
	if err != nil {
		return nil, err
	}
	t.absorbSession(retryResp.Header)
	return retryResp, nil
}
