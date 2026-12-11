package main

import (
	"bytes"
	"context"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	librespot "github.com/devgianlu/go-librespot"
	"github.com/devgianlu/go-librespot/ap"
	"github.com/devgianlu/go-librespot/apresolve"
	"github.com/devgianlu/go-librespot/audio"
	"github.com/devgianlu/go-librespot/login5"
	pbspotify "github.com/devgianlu/go-librespot/proto/spotify"
	pbdata "github.com/devgianlu/go-librespot/proto/spotify/clienttoken/data/v0"
	pbhttp "github.com/devgianlu/go-librespot/proto/spotify/clienttoken/http/v0"
	login5pb "github.com/devgianlu/go-librespot/proto/spotify/login5/v3"
	credentialspb "github.com/devgianlu/go-librespot/proto/spotify/login5/v3/credentials"
	"github.com/devgianlu/go-librespot/spclient"
	"golang.org/x/oauth2"
	"google.golang.org/protobuf/proto"
)

type spotifySession struct {
	ap                  *ap.Accesspoint
	sp                  *spclient.Spclient
	audioKey            *audio.KeyProvider
	client              *http.Client
	log                 logger
	clientTokenRejected atomic.Bool
}

var errClientTokenRejected = errors.New("Spotify rejected the audio helper's client token")

// Both librespot clients keep their client token for their entire lifetime.
// Remember rejections so the next health check or playback can reconnect.
type clientTokenTransport struct {
	http.RoundTripper
	rejected *atomic.Bool
}

func (t clientTokenTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	resp, err := t.RoundTripper.RoundTrip(req)
	if err != nil {
		return resp, err
	}
	isLogin5 := req.URL.Hostname() == "login5.spotify.com"
	if resp.StatusCode == http.StatusUnauthorized &&
		(isLogin5 || resp.Header.Get("Client-Token-Error") == "EXPIRED_CLIENTTOKEN") {
		t.rejected.Store(true)
	}
	if isLogin5 && resp.StatusCode != http.StatusOK {
		// Keep the HTTP status for error reporting. An untrusted response
		// body could echo credentials, and login5 includes it in its logs.
		_ = resp.Body.Close()
		resp.Body = http.NoBody
	}
	return resp, nil
}

func (s *spotifySession) Close() {
	if s != nil && s.ap != nil {
		s.ap.Close()
	}
}

func (s *spotifySession) alive() bool {
	if s == nil {
		return false
	}
	if s.ap == nil {
		return true
	}
	select {
	case <-s.ap.Done():
		return false
	default:
		return true
	}
}

type authStatus struct {
	State     string `json:"state"`
	Username  string `json:"username,omitempty"`
	URL       string `json:"url,omitempty"`
	Code      string `json:"code,omitempty"`
	ExpiresAt int64  `json:"expiresAt,omitempty"`
	Error     string `json:"error,omitempty"`
}

type sessionManager struct {
	dir    string
	log    logger
	client *http.Client

	mu       sync.Mutex
	state    *persistedState
	session  *spotifySession
	auth     authStatus
	starting bool
	cancel   context.CancelFunc
	webToken string
	webUser  string
}

func (m *sessionManager) setWebToken(token, username string) {
	m.mu.Lock()
	m.webToken, m.webUser = token, username
	m.mu.Unlock()
}

func newSessionManager(dir string, log logger) (*sessionManager, error) {
	state, err := loadPersistedState(dir)
	if err != nil {
		return nil, err
	}
	if state.DeviceID == "" {
		state.DeviceID, err = newDeviceID()
		if err != nil {
			return nil, fmt.Errorf("generate device id: %w", err)
		}
		if err := savePersistedState(dir, state); err != nil {
			return nil, err
		}
	}
	return &sessionManager{
		dir:    dir,
		log:    log,
		client: librespot.NewHttpClient(),
		state:  state,
		auth:   authStatus{State: "starting"},
	}, nil
}

func (m *sessionManager) start(forceDevice bool) {
	m.mu.Lock()
	if !forceDevice && (m.starting || m.sessionReady()) {
		m.mu.Unlock()
		return
	}
	if m.cancel != nil {
		m.cancel()
	}
	ctx, cancel := context.WithCancel(context.Background())
	m.cancel = cancel
	m.starting = true
	if m.session != nil && m.session.clientTokenRejected.Load() {
		m.log.Warnf("Spotify rejected the audio client token; reconnecting")
		m.state.clearClientToken()
	}
	m.session.Close()
	m.session = nil
	m.auth = authStatus{State: "starting"}
	if forceDevice {
		m.state.Username = ""
		m.state.Credentials = nil
		m.state.clearClientToken()
	}
	m.mu.Unlock()

	go func() {
		err := m.connect(ctx, forceDevice)
		m.mu.Lock()
		defer m.mu.Unlock()
		if ctx.Err() != nil {
			return
		}
		m.starting = false
		if err != nil {
			m.log.WithError(err).Warnf("Spotify audio connection failed")
			m.auth = authStatus{State: "error", Error: friendlyAuthError(err)}
		} else {
			m.auth = authStatus{State: "signed_in", Username: m.state.Username}
		}
	}()
}

func (m *sessionManager) stop() {
	m.mu.Lock()
	if m.cancel != nil {
		m.cancel()
	}
	sess := m.session
	m.session = nil
	m.starting = false
	m.mu.Unlock()
	sess.Close()
}

func (m *sessionManager) logout() {
	m.mu.Lock()
	if m.cancel != nil {
		m.cancel()
	}
	sess := m.session
	m.session = nil
	m.starting = false
	m.webToken, m.webUser = "", ""
	m.auth = authStatus{State: "signed_out"}
	state := &persistedState{DeviceID: m.state.DeviceID}
	m.state = state
	_ = os.Remove(statePath(m.dir))
	_ = savePersistedState(m.dir, state)
	m.mu.Unlock()
	sess.Close()
}

// sessionReady must be called with m.mu held.
func (m *sessionManager) sessionReady() bool {
	return m.session.alive() && !m.session.clientTokenRejected.Load() &&
		!m.state.clientTokenNeedsRefresh(time.Now())
}

func (m *sessionManager) status() (authStatus, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.auth, m.sessionReady()
}

func (m *sessionManager) ensureAlive() {
	m.mu.Lock()
	reconnect := m.session != nil && !m.sessionReady()
	m.mu.Unlock()
	if reconnect {
		m.start(false)
	}
}

func (m *sessionManager) setAuth(ctx context.Context, status authStatus) {
	m.mu.Lock()
	if ctx.Err() == nil {
		m.auth = status
	}
	m.mu.Unlock()
}

func (m *sessionManager) wait(ctx context.Context) (*spotifySession, error) {
	m.start(false)
	for {
		m.mu.Lock()
		sess := m.session
		ready := m.sessionReady()
		auth := m.auth
		working := m.starting
		m.mu.Unlock()
		if ready {
			return sess, nil
		}
		if auth.State == "login_required" {
			return nil, &loginRequiredError{auth: auth}
		}
		if auth.State == "error" {
			return nil, errors.New(auth.Error)
		}
		if !working {
			return nil, errors.New("Spotify audio session is not ready")
		}
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-time.After(150 * time.Millisecond):
		}
	}
}

type loginRequiredError struct {
	auth authStatus
}

func (e *loginRequiredError) Error() string {
	if e.auth.URL == "" {
		return "Spotify audio sign-in is required"
	}
	if e.auth.Code != "" {
		return fmt.Sprintf("Spotify audio sign-in is required: open %s and enter code %s", e.auth.URL, e.auth.Code)
	}
	return "Spotify audio sign-in is required: open " + e.auth.URL
}

func friendlyAuthError(err error) string {
	var httpErr *login5.HTTPError
	var apErr *ap.AccesspointLoginError
	switch {
	case errors.Is(err, context.Canceled):
		return "Spotify audio sign-in was cancelled"
	case errors.As(err, &httpErr):
		switch {
		case httpErr.StatusCode == http.StatusUnauthorized:
			return "Spotify rejected the audio client token after refresh (HTTP 401). Try again."
		case httpErr.Retryable():
			return fmt.Sprintf("Spotify's audio sign-in service is temporarily unavailable (HTTP %d). Try again.", httpErr.StatusCode)
		}
	case errors.As(err, &apErr) && apErr.Message.GetErrorCode() == pbspotify.ErrorCode_PremiumAccountRequired:
		return "Spotify Premium is required for audio playback."
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return "Spotify audio sign-in timed out. Try again."
	}
	msg := err.Error()
	switch {
	case strings.Contains(msg, "audio key") && (strings.Contains(msg, "0 1") || strings.Contains(msg, "code 0")):
		return "Spotify refused this account's audio key. New Spotify accounts may not support librespot playback."
	case strings.Contains(msg, "accesspoint login failed"):
		return "Spotify audio login failed: " + msg
	default:
		return msg
	}
}

func (m *sessionManager) persistState(ctx context.Context, state persistedState) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if err := ctx.Err(); err != nil {
		return err
	}
	m.state = &state
	return savePersistedState(m.dir, &state)
}

func (m *sessionManager) refreshClientToken(ctx context.Context, state *persistedState) error {
	granted, err := retrieveClientToken(ctx, m.client, state.DeviceID)
	if err != nil {
		return fmt.Errorf("get Spotify client token: %w", err)
	}
	now := time.Now()
	state.ClientToken = granted.GetToken()
	state.ClientTokenExpiresAt = now.Add(time.Duration(granted.GetExpiresAfterSeconds()) * time.Second).Unix()
	state.ClientTokenRefreshAt = 0
	if seconds := granted.GetRefreshAfterSeconds(); seconds > 0 {
		state.ClientTokenRefreshAt = now.Add(time.Duration(seconds) * time.Second).Unix()
	}
	return m.persistState(ctx, *state)
}

func (m *sessionManager) loginWithClientToken(ctx context.Context, client *http.Client, rejected *atomic.Bool, state *persistedState, credentials *credentialspb.StoredCredential) (*login5.Login5, error) {
	// The library retries outages for as long as the context permits.
	loginCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	l5 := login5.NewLogin5(m.log, client, state.DeviceID, state.ClientToken)
	err := l5.Login(loginCtx, credentials)
	var httpErr *login5.HTTPError
	if errors.As(err, &httpErr) && httpErr.StatusCode == http.StatusUnauthorized {
		m.log.WithError(err).Warnf("Spotify login5 rejected the audio client token; refreshing it")
		state.clearClientToken()
		if err := m.persistState(ctx, *state); err != nil {
			return nil, err
		}
		if err := m.refreshClientToken(loginCtx, state); err != nil {
			return nil, err
		}
		rejected.Store(false)
		l5 = login5.NewLogin5(m.log, client, state.DeviceID, state.ClientToken)
		err = l5.Login(loginCtx, credentials)
		if errors.As(err, &httpErr) && httpErr.StatusCode == http.StatusUnauthorized {
			state.clearClientToken()
			err = errors.Join(err, m.persistState(ctx, *state))
		}
	}
	if err != nil {
		return nil, fmt.Errorf("Spotify login5: %w", err)
	}
	return l5, nil
}

func shouldPairAfterAPError(err error, usingWebToken bool) bool {
	var loginErr *ap.AccesspointLoginError
	if !errors.As(err, &loginErr) {
		return false
	}
	switch loginErr.Message.GetErrorCode() {
	case pbspotify.ErrorCode_BadCredentials, pbspotify.ErrorCode_CouldNotValidateCredentials:
		return true
	case pbspotify.ErrorCode_InvalidAppKey, pbspotify.ErrorCode_ApplicationBanned:
		return usingWebToken
	default:
		return false
	}
}

func rejectedLogin5Credentials(err error) bool {
	var loginErr *login5.LoginError
	return errors.As(err, &loginErr) && loginErr.Code == login5pb.LoginError_INVALID_CREDENTIALS
}

func (m *sessionManager) connect(ctx context.Context, forceDevice bool) (err error) {
	m.mu.Lock()
	state := *m.state
	webToken, webUser := m.webToken, m.webUser
	m.mu.Unlock()

	if state.DeviceID == "" {
		state.DeviceID, err = newDeviceID()
		if err != nil {
			return fmt.Errorf("generate device id: %w", err)
		}
	}
	if _, err := hex.DecodeString(state.DeviceID); err != nil || len(state.DeviceID) != 40 {
		return fmt.Errorf("invalid stored device id")
	}
	if state.clientTokenNeedsRefresh(time.Now()) {
		if state.ClientToken == "" {
			// Persist a forced reset or a rejection observed by a running
			// session even if Spotify's token endpoint is unavailable.
			if err := m.persistState(ctx, state); err != nil {
				return err
			}
		}
		if err := m.refreshClientToken(ctx, &state); err != nil {
			return err
		}
	}

	resolver := apresolve.NewApResolver(m.log, m.client, apresolve.FirewallFriendlyPorts)
	apAddr, err := resolver.GetAccesspoint(ctx)
	if err != nil {
		return fmt.Errorf("find Spotify access point: %w", err)
	}
	accesspoint := ap.NewAccesspoint(m.log, apAddr, state.DeviceID)
	closeOnError := true
	defer func() {
		if closeOnError {
			accesspoint.Close()
		}
	}()

	authenticated := false
	usedDeviceAuth := false
	if !forceDevice && state.Username != "" && len(state.Credentials) > 0 {
		if err := accesspoint.ConnectStored(ctx, state.Username, state.Credentials); err != nil {
			if !shouldPairAfterAPError(err, false) {
				return fmt.Errorf("connect with stored Spotify audio credentials: %w", err)
			}
			m.log.WithError(err).Warnf("stored audio login failed; asking to pair again")
			accesspoint.Close()
			accesspoint = ap.NewAccesspoint(m.log, apAddr, state.DeviceID)
		} else {
			authenticated = true
		}
	} else if !forceDevice && webToken != "" {
		if err := accesspoint.ConnectSpotifyToken(ctx, webUser, webToken); err != nil {
			if !shouldPairAfterAPError(err, true) {
				return fmt.Errorf("connect with Spotify Web API token: %w", err)
			}
			m.log.WithError(err).Warnf("Web API token could not start the audio session; falling back to device login")
			accesspoint.Close()
			accesspoint = ap.NewAccesspoint(m.log, apAddr, state.DeviceID)
		} else {
			authenticated = true
		}
	}
	if !authenticated {
		if err := m.deviceAuthorize(ctx, accesspoint); err != nil {
			return err
		}
		usedDeviceAuth = true
	}

	candUser := accesspoint.Username()
	candCreds := append([]byte(nil), accesspoint.StoredCredentials()...)

	sess := &spotifySession{ap: accesspoint, client: m.client, log: m.log}
	authClient := *m.client
	transport := authClient.Transport
	if transport == nil {
		transport = http.DefaultTransport
	}
	authClient.Transport = clientTokenTransport{transport, &sess.clientTokenRejected}
	l5, err := m.loginWithClientToken(ctx, &authClient, &sess.clientTokenRejected, &state, &credentialspb.StoredCredential{
		Username: candUser,
		Data:     candCreds,
	})
	if err != nil && !usedDeviceAuth && rejectedLogin5Credentials(err) {
		m.log.WithError(err).Warnf("Spotify login5 rejected audio credentials; falling back to device login")
		state.Username = ""
		state.Credentials = nil
		if persistErr := m.persistState(ctx, state); persistErr != nil {
			return persistErr
		}
		accesspoint.Close()
		accesspoint = ap.NewAccesspoint(m.log, apAddr, state.DeviceID)
		sess.ap = accesspoint
		if err := m.deviceAuthorize(ctx, accesspoint); err != nil {
			return err
		}
		candUser = accesspoint.Username()
		candCreds = append([]byte(nil), accesspoint.StoredCredentials()...)
		l5, err = m.loginWithClientToken(ctx, &authClient, &sess.clientTokenRejected, &state, &credentialspb.StoredCredential{
			Username: candUser,
			Data:     candCreds,
		})
	}
	if err != nil {
		return err
	}
	state.Username = candUser
	state.Credentials = candCreds
	if err := m.persistState(ctx, state); err != nil {
		return err
	}
	spAddr, err := resolver.GetSpclient(ctx)
	if err != nil {
		return fmt.Errorf("find Spotify metadata service: %w", err)
	}
	accessToken := l5.AccessToken()
	sp, err := spclient.NewSpclient(ctx, m.log, &authClient, spAddr, func(ctx context.Context, force bool) (string, error) {
		if sess.clientTokenRejected.Load() {
			return "", errClientTokenRejected
		}
		return accessToken(ctx, force)
	}, state.DeviceID, state.ClientToken)
	if err != nil {
		return fmt.Errorf("start Spotify metadata client: %w", err)
	}

	sess.sp = sp
	sess.audioKey = audio.NewAudioKeyProvider(m.log, accesspoint)
	m.mu.Lock()
	if ctx.Err() != nil {
		m.mu.Unlock()
		return ctx.Err()
	}
	m.session = sess
	m.mu.Unlock()
	closeOnError = false
	return nil
}

var spotifyScopes = []string{
	"app-remote-control",
	"playlist-modify",
	"playlist-modify-private",
	"playlist-modify-public",
	"playlist-read",
	"playlist-read-collaborative",
	"playlist-read-private",
	"streaming",
	"user-library-modify",
	"user-library-read",
	"user-modify-playback-state",
	"user-read-currently-playing",
	"user-read-email",
	"user-read-playback-position",
	"user-read-playback-state",
	"user-read-private",
	"user-read-recently-played",
	"user-top-read",
}

func (m *sessionManager) deviceAuthorize(ctx context.Context, accesspoint *ap.Accesspoint) error {
	conf := &oauth2.Config{
		ClientID: librespot.ClientIdHex,
		Scopes:   spotifyScopes,
		Endpoint: oauth2.Endpoint{
			AuthURL:       "https://accounts.spotify.com/authorize",
			TokenURL:      "https://accounts.spotify.com/api/token",
			DeviceAuthURL: "https://accounts.spotify.com/oauth2/device/authorize",
		},
	}
	da, err := conf.DeviceAuth(ctx)
	if err != nil {
		return fmt.Errorf("start Spotify device login: %w", safeDeviceLoginError(err))
	}
	authURL := da.VerificationURIComplete
	if authURL == "" {
		authURL = da.VerificationURI
	}
	m.setAuth(ctx, authStatus{
		State:     "login_required",
		URL:       authURL,
		Code:      da.UserCode,
		ExpiresAt: da.Expiry.Unix(),
	})
	token, err := conf.DeviceAccessToken(ctx, da)
	if err != nil {
		return fmt.Errorf("complete Spotify device login: %w", safeDeviceLoginError(err))
	}
	username, _ := token.Extra("username").(string)
	if err := accesspoint.ConnectSpotifyToken(ctx, username, token.AccessToken); err != nil {
		return fmt.Errorf("use Spotify device token: %w", err)
	}
	m.setAuth(ctx, authStatus{State: "starting"})
	return nil
}

func safeDeviceLoginError(err error) error {
	var responseErr *oauth2.RetrieveError
	if errors.As(err, &responseErr) {
		// OAuth error bodies and descriptions can contain sensitive values.
		return fmt.Errorf("Spotify Accounts returned HTTP %d", responseErr.Response.StatusCode)
	}
	return err
}

func retrieveClientToken(ctx context.Context, c *http.Client, deviceID string) (*pbhttp.GrantedTokenResponse, error) {
	body, err := proto.Marshal(&pbhttp.ClientTokenRequest{
		RequestType: pbhttp.ClientTokenRequestType_REQUEST_CLIENT_DATA_REQUEST,
		Request: &pbhttp.ClientTokenRequest_ClientData{
			ClientData: &pbhttp.ClientDataRequest{
				ClientId:      librespot.ClientIdHex,
				ClientVersion: librespot.SpotifyLikeClientVersion(),
				Data: &pbhttp.ClientDataRequest_ConnectivitySdkData{
					ConnectivitySdkData: &pbdata.ConnectivitySdkData{
						DeviceId:             deviceID,
						PlatformSpecificData: librespot.GetPlatformSpecificData(),
					},
				},
			},
		},
	})
	if err != nil {
		return nil, err
	}
	reqURL, _ := url.Parse("https://clienttoken.spotify.com/v1/clienttoken")
	req := &http.Request{
		Method: "POST",
		URL:    reqURL,
		Header: http.Header{
			"Accept":     []string{"application/x-protobuf"},
			"User-Agent": []string{librespot.UserAgent()},
		},
		Body: io.NopCloser(bytes.NewReader(body)),
	}
	resp, err := c.Do(req.WithContext(ctx))
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("clienttoken returned HTTP %d", resp.StatusCode)
	}
	respBody, err := io.ReadAll(resp.Body)
	if err != nil {
		return nil, err
	}
	var protoResp pbhttp.ClientTokenResponse
	if err := proto.Unmarshal(respBody, &protoResp); err != nil {
		return nil, err
	}
	if protoResp.ResponseType != pbhttp.ClientTokenResponseType_RESPONSE_GRANTED_TOKEN_RESPONSE {
		return nil, fmt.Errorf("clienttoken response %s is not supported", protoResp.ResponseType)
	}
	granted := protoResp.GetGrantedToken()
	if granted.GetToken() == "" {
		return nil, errors.New("Spotify clienttoken was empty")
	}
	if granted.GetExpiresAfterSeconds() <= 0 {
		return nil, errors.New("Spotify clienttoken did not provide a valid expiration")
	}
	return granted, nil
}
