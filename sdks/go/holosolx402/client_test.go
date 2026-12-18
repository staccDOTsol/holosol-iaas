package holosolx402

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestTransport402PinningBazaarEchoAndSessionReuse(t *testing.T) {
	pr := PaymentRequired{
		X402Version: 2,
		Resource:    map[string]any{"url": "https://holosol.xyz/rpc"},
		Accepts: []PaymentRequirements{{
			Scheme:  "exact",
			Network: SolanaMainnetCAIP2,
			Amount:  "100",
			Asset:   USDCSolanaMint,
			PayTo:   "EimgziyPcdpPeQArPdAf1FBLh8G4Mtw8payWdEaXn7cv",
			Extra: map[string]any{
				"feePayer":    KobaruFeePayer,
				"facilitator": KobaruFacilitatorURL,
			},
		}},
		Extensions: map[string]any{
			"bazaar": map[string]any{"info": map[string]any{"input": map[string]any{"type": "http"}}},
		},
	}
	prHdr, err := EncodeBase64JSON(pr)
	if err != nil {
		t.Fatal(err)
	}

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get(HeaderHolosolSession) == "hk_go_cached_token" {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":1,"result":480911112}`))
			return
		}
		if sig := r.Header.Get(HeaderPaymentSig); sig != "" {
			var got PaymentPayload
			if err := DecodeBase64JSON(sig, &got); err != nil {
				t.Fatalf("bad sig header: %v", err)
			}
			if got.Accepted.Extra["feePayer"] != PayAIFeePayer {
				t.Fatalf("expected pinned PayAI feePayer, got %v", got.Accepted.Extra["feePayer"])
			}
			if got.Extensions == nil || got.Extensions["bazaar"] == nil {
				t.Fatalf("expected bazaar extension echo")
			}
			payResp, _ := EncodeBase64JSON(map[string]any{"success": true, "sessionToken": "hk_go_cached_token"})
			w.Header().Set(HeaderPaymentResponse, payResp)
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":1,"result":480911111}`))
			return
		}
		w.Header().Set(HeaderPaymentRequired, prHdr)
		w.WriteHeader(http.StatusPaymentRequired)
		_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":1,"error":{"code":-32002,"message":"pay"}}`))
	}))
	defer srv.Close()

	tr := &Transport{
		Facilitator: "payai",
		PayHandler: func(req *PaymentRequired, sel SelectedRail) (*PaymentPayload, error) {
			if !sel.IncludeMemo || !sel.ZeroSolGas {
				t.Fatalf("expected PayAI memo=true zeroSolGas=true")
			}
			return &PaymentPayload{
				X402Version: X402Version,
				Resource:    req.Resource,
				Accepted:    sel.Accepted,
				Payload:     map[string]any{"transaction": "AQID"},
			}, nil
		},
	}
	client := NewHTTPClient(tr)

	for i, want := range []float64{480911111, 480911112} {
		resp, err := client.Post(srv.URL, "application/json", bytes.NewBufferString(`{"jsonrpc":"2.0","id":1,"method":"getSlot"}`))
		if err != nil {
			t.Fatalf("call %d failed: %v", i, err)
		}
		var out map[string]any
		if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
			t.Fatal(err)
		}
		_ = resp.Body.Close()
		if out["result"] != want {
			t.Fatalf("call %d: want %v got %v", i, want, out["result"])
		}
	}
	if !tr.HasSessionToken() {
		t.Fatal("expected cached session token")
	}

	if len(EVMChains) != 13 {
		t.Fatalf("expected 13 EVM chains, got %d", len(EVMChains))
	}
	if u, err := EVMURL("4663"); err != nil || u != "https://holosol.xyz/evm/robinhood" {
		t.Fatalf("expected robinhood alias url, got %q err=%v", u, err)
	}
}
