package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"reflect"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/devgianlu/go-librespot/ap"
	"github.com/devgianlu/go-librespot/login5"
	pbspotify "github.com/devgianlu/go-librespot/proto/spotify"
	pbhttp "github.com/devgianlu/go-librespot/proto/spotify/clienttoken/http/v0"
	pblogin "github.com/devgianlu/go-librespot/proto/spotify/login5/v3"
	credentialspb "github.com/devgianlu/go-librespot/proto/spotify/login5/v3/credentials"
	"google.golang.org/protobuf/proto"
)

type authTransport func(*http.Request) (*http.Response, error)

func (f authTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	return f(req)
}

func authResponse(code int, body string) *http.Response {
	return &http.Response{
		StatusCode: code,
		Status:     http.StatusText(code),
		Body:       io.NopCloser(strings.NewReader(body)),
	}
}

const testDeviceID = "0123456789012345678901234567890123456789"

func TestShouldPairAfterAPError(t *testing.T) {
	for _, tt := range []struct {
		code     pbspotify.ErrorCode
		webToken bool
		stored   bool
	}{
		{pbspotify.ErrorCode_BadCredentials, true, true},
		{pbspotify.ErrorCode_CouldNotValidateCredentials, true, true},
		{pbspotify.ErrorCode_InvalidAppKey, true, false},
		{pbspotify.ErrorCode_ApplicationBanned, true, false},
		{pbspotify.ErrorCode_PremiumAccountRequired, false, false},
	} {
		t.Run(tt.code.String(), func(t *testing.T) {
			err := fmt.Errorf("AP connection failed: %w", &ap.AccesspointLoginError{
				Message: &pbspotify.APLoginFailed{ErrorCode: tt.code.Enum()},
			})
			if got := shouldPairAfterAPError(err, true); got != tt.webToken {
				t.Errorf("pair after Web API token failure = %v, want %v", got, tt.webToken)
			}
			if got := shouldPairAfterAPError(err, false); got != tt.stored {
				t.Errorf("pair after stored credential failure = %v, want %v", got, tt.stored)
			}
		})
	}
	if shouldPairAfterAPError(context.DeadlineExceeded, true) || shouldPairAfterAPError(context.DeadlineExceeded, false) {
		t.Error("a timeout should never trigger pairing")
	}
}

func testCachedState() *persistedState {
	return &persistedState{
		DeviceID:             testDeviceID,
		ClientToken:          "cached",
		ClientTokenRefreshAt: time.Now().Add(time.Hour).Unix(),
		ClientTokenExpiresAt: time.Now().Add(2 * time.Hour).Unix(),
		Username:             "user",
		Credentials:          []byte("stored"),
	}
}

func authProtoResponse(t *testing.T, message proto.Message) *http.Response {
	t.Helper()
	body, err := proto.Marshal(message)
	if err != nil {
		t.Fatal(err)
	}
	return authResponse(http.StatusOK, string(body))
}

func grantedClientToken(t *testing.T) *http.Response {
	t.Helper()
	return authProtoResponse(t, &pbhttp.ClientTokenResponse{
		ResponseType: pbhttp.ClientTokenResponseType_RESPONSE_GRANTED_TOKEN_RESPONSE,
		Response: &pbhttp.ClientTokenResponse_GrantedToken{GrantedToken: &pbhttp.GrantedTokenResponse{
			Token: "fresh", RefreshAfterSeconds: 3600, ExpiresAfterSeconds: 7200,
		}},
	})
}

func TestConnectRefreshesLegacyClientToken(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(statePath(dir), []byte(`{"device_id":"`+testDeviceID+`","client_token":"legacy"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	m, err := newSessionManager(dir, logger{})
	if err != nil {
		t.Fatal(err)
	}
	var hosts []string
	m.client = &http.Client{Transport: authTransport(func(req *http.Request) (*http.Response, error) {
		hosts = append(hosts, req.URL.Host)
		if req.URL.Host == "clienttoken.spotify.com" {
			return grantedClientToken(t), nil
		}
		return authResponse(http.StatusServiceUnavailable, ""), nil
	})}
	_ = m.connect(context.Background(), false)
	if !reflect.DeepEqual(hosts, []string{"clienttoken.spotify.com", "apresolve.spotify.com"}) {
		t.Errorf("requests went to %v, want token refresh before AP discovery", hosts)
	}
	state, err := loadPersistedState(dir)
	if err != nil {
		t.Fatal(err)
	}
	if state.DeviceID != testDeviceID || state.ClientToken != "fresh" {
		t.Fatal("refresh did not persist the new token for the existing device")
	}
	if state.ClientTokenRefreshAt <= time.Now().Unix() || state.ClientTokenExpiresAt-state.ClientTokenRefreshAt != 3600 {
		t.Fatal("refresh and expiration times did not match the grant")
	}
}

func TestConnectRefreshesClientTokenWhenDue(t *testing.T) {
	for _, reason := range []string{"refresh due", "expired", "still valid"} {
		t.Run(reason, func(t *testing.T) {
			state := testCachedState()
			now := time.Now().Unix()
			switch reason {
			case "refresh due":
				state.ClientTokenRefreshAt = now
			case "expired":
				state.ClientTokenExpiresAt = now - 1
			}
			var refreshed bool
			m := &sessionManager{dir: t.TempDir(), state: state, client: &http.Client{
				Transport: authTransport(func(req *http.Request) (*http.Response, error) {
					if req.URL.Host == "clienttoken.spotify.com" {
						refreshed = true
						return grantedClientToken(t), nil
					}
					return authResponse(http.StatusServiceUnavailable, ""), nil
				}),
			}}
			_ = m.connect(context.Background(), false)
			if refreshed != (reason != "still valid") {
				t.Errorf("refreshed = %v for %s", refreshed, reason)
			}
			if m.state.Username != state.Username || !reflect.DeepEqual(m.state.Credentials, state.Credentials) {
				t.Error("client token refresh changed the saved credentials")
			}
		})
	}
}

func TestLogin5RefreshesClientTokenOnceAfter401(t *testing.T) {
	for _, outcome := range []string{"accepted", "rejected again", "refresh failed"} {
		t.Run(outcome, func(t *testing.T) {
			state := *testCachedState()
			var tokens []string
			var refreshes int
			transport := authTransport(func(req *http.Request) (*http.Response, error) {
				switch req.URL.Host {
				case "clienttoken.spotify.com":
					refreshes++
					if outcome == "refresh failed" {
						return authResponse(http.StatusServiceUnavailable, ""), nil
					}
					return grantedClientToken(t), nil
				case "login5.spotify.com":
					tokens = append(tokens, req.Header.Get("Client-Token"))
					body, err := io.ReadAll(req.Body)
					if err != nil {
						t.Fatal(err)
					}
					req.Body.Close()
					var login pblogin.LoginRequest
					if err := proto.Unmarshal(body, &login); err != nil {
						t.Fatal(err)
					}
					if login.GetStoredCredential().GetUsername() != "user" || string(login.GetStoredCredential().GetData()) != "stored" {
						t.Fatal("login5 did not receive the stored audio credentials")
					}
					if len(tokens) == 1 || outcome == "rejected again" {
						return authResponse(http.StatusUnauthorized, "secret echoed in the response"), nil
					}
					return authProtoResponse(t, &pblogin.LoginResponse{
						Response: &pblogin.LoginResponse_Ok{Ok: &pblogin.LoginOk{AccessToken: "access"}},
					}), nil
				default:
					t.Fatalf("unexpected host %q", req.URL.Host)
					return nil, nil
				}
			})
			m := &sessionManager{dir: t.TempDir(), client: &http.Client{Transport: transport}}
			var rejected atomic.Bool
			client := &http.Client{Transport: clientTokenTransport{transport, &rejected}}
			_, err := m.loginWithClientToken(context.Background(), client, &rejected, &state, &credentialspb.StoredCredential{
				Username: state.Username,
				Data:     state.Credentials,
			})
			if (err == nil) != (outcome == "accepted") {
				t.Fatalf("unexpected login result: %v", err)
			}
			if err != nil && strings.Contains(err.Error(), "secret echoed") {
				t.Fatal("login error exposed the response body")
			}
			wantTokens := []string{"cached", "fresh"}
			if outcome == "refresh failed" {
				wantTokens = []string{"cached"}
			}
			if refreshes != 1 || !reflect.DeepEqual(tokens, wantTokens) {
				t.Errorf("got %d refreshes and login tokens %v, want one refresh and %v", refreshes, tokens, wantTokens)
			}
			saved, err := loadPersistedState(m.dir)
			if err != nil {
				t.Fatal(err)
			}
			if saved.Username != "user" || string(saved.Credentials) != "stored" {
				t.Error("login5 retry did not preserve the saved audio credentials")
			}
			if outcome == "accepted" && (saved.ClientToken != "fresh" || rejected.Load()) {
				t.Error("login5 retry did not save and accept the new token")
			}
			if outcome != "accepted" && (saved.ClientToken != "" || saved.ClientTokenExpiresAt != 0 || saved.ClientTokenRefreshAt != 0) {
				t.Error("failed retry left a rejected token cached")
			}
		})
	}
}

func TestForceDeviceClearsClientToken(t *testing.T) {
	m := &sessionManager{
		dir:   t.TempDir(),
		state: testCachedState(),
		client: &http.Client{Transport: authTransport(func(*http.Request) (*http.Response, error) {
			return authResponse(http.StatusServiceUnavailable, ""), nil
		})},
	}
	m.start(true)
	waitForAuthAttempt(t, m)
	state, err := loadPersistedState(m.dir)
	if err != nil {
		t.Fatal(err)
	}
	if state.ClientToken != "" || state.ClientTokenExpiresAt != 0 || state.ClientTokenRefreshAt != 0 {
		t.Error("force pairing kept the cached client token or its timestamps")
	}
}

func TestRunningSessionReconnectsAfterClientTokenRejection(t *testing.T) {
	sess := &spotifySession{}
	transport := clientTokenTransport{
		RoundTripper: authTransport(func(*http.Request) (*http.Response, error) {
			resp := authResponse(http.StatusUnauthorized, "")
			resp.Header = http.Header{"Client-Token-Error": {"EXPIRED_CLIENTTOKEN"}}
			return resp, nil
		}),
		rejected: &sess.clientTokenRejected,
	}
	req, err := http.NewRequest(http.MethodGet, "https://metadata.example/track", nil)
	if err != nil {
		t.Fatal(err)
	}
	resp, err := transport.RoundTrip(req)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	m := &sessionManager{
		dir:     t.TempDir(),
		state:   testCachedState(),
		session: sess,
		client: &http.Client{Transport: authTransport(func(req *http.Request) (*http.Response, error) {
			if req.URL.Host == "clienttoken.spotify.com" {
				return grantedClientToken(t), nil
			}
			return authResponse(http.StatusServiceUnavailable, ""), nil
		})},
	}
	m.ensureAlive()
	waitForAuthAttempt(t, m)
	state, err := loadPersistedState(m.dir)
	if err != nil {
		t.Fatal(err)
	}
	if state.ClientToken != "fresh" || string(state.Credentials) != "stored" {
		t.Error("running session did not reconnect with a new token and the saved credentials")
	}
}

func waitForAuthAttempt(t *testing.T, m *sessionManager) {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for {
		m.mu.Lock()
		starting := m.starting
		m.mu.Unlock()
		if !starting {
			return
		}
		if time.Now().After(deadline) {
			t.Fatal("connection did not finish")
		}
		time.Sleep(time.Millisecond)
	}
}

func TestStartKeepsAnExistingSession(t *testing.T) {
	sess := &spotifySession{}
	m := &sessionManager{
		state:   testCachedState(),
		session: sess,
		auth:    authStatus{State: "signed_in"},
	}
	m.start(false)
	if m.session != sess || m.starting {
		t.Fatalf("existing session was replaced")
	}
}

func TestWaitReturnsAnExistingSession(t *testing.T) {
	sess := &spotifySession{}
	m := &sessionManager{
		state:   testCachedState(),
		session: sess,
		auth:    authStatus{State: "signed_in"},
	}
	got, err := m.wait(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if got != sess {
		t.Fatalf("wait returned %p, want %p", got, sess)
	}
}

func TestLogoutForgetsAudioCredentials(t *testing.T) {
	dir := t.TempDir()
	m := &sessionManager{
		dir:   dir,
		state: &persistedState{DeviceID: "0123456789012345678901234567890123456789", Username: "u", Credentials: []byte("secret")},
	}
	m.logout()
	if m.auth.State != "signed_out" || m.session != nil {
		t.Fatalf("logout left %+v / %v", m.auth, m.session)
	}
	state, err := loadPersistedState(dir)
	if err != nil {
		t.Fatal(err)
	}
	if state.Username != "" || len(state.Credentials) != 0 {
		t.Fatalf("credentials survived logout: %+v", state)
	}
	if state.DeviceID == "" {
		t.Fatal("device id was forgotten")
	}
	if _, err := os.Stat(statePath(dir)); err != nil {
		t.Fatal(err)
	}
}

func TestRejectedLogin5CredentialsOnlyMatchesInvalidCredentials(t *testing.T) {
	if !rejectedLogin5Credentials(fmt.Errorf("Spotify login5: %w", &login5.LoginError{Code: pblogin.LoginError_INVALID_CREDENTIALS})) {
		t.Fatal("expected INVALID_CREDENTIALS to trigger device pairing fallback")
	}
	for _, err := range []error{
		fmt.Errorf("Spotify login5: %w", &login5.LoginError{Code: pblogin.LoginError_TRY_AGAIN_LATER}),
		fmt.Errorf("Spotify login5: %w", &login5.HTTPError{StatusCode: http.StatusServiceUnavailable}),
		errors.New("network timeout"),
	} {
		if rejectedLogin5Credentials(err) {
			t.Fatalf("unexpected pairing fallback for %v", err)
		}
	}
}
