// 회사 로그인(SSO)을 연습하는 가짜 회사. 사내 홈페이지와 OIDC 로그인 서버를 함께 흉내 낸다.
// 비밀번호가 코드에 있으므로 노트북 밖에서는 켜지 않는다.
package main

import (
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	_ "embed"
	"encoding/base64"
	"encoding/json"
	"html/template"
	"log"
	"math/big"
	"net/http"
	"net/url"
	"os"
	"strings"
	"sync"
	"time"
)

const (
	issuer       = "http://company.localhost:3002"
	clientID     = "prism"
	clientSecret = "practice-secret"
	password     = "company-local"
	cookieName   = "company_session"
	keyID        = "practice-key"
)

type person struct{ No, Name, Email string }

// 앞의 네 명은 db/dev-seed.sql의 계정과 같다. emp-099는 프리즘에 없어서 로그인이 막혀야 한다.
var people = map[string]person{
	"emp-001": {"emp-001", "관리자", "admin@jungle.example"},
	"emp-014": {"emp-014", "김지훈", "jihun@jungle.example"},
	"emp-022": {"emp-022", "이서연", "seoyeon@jungle.example"},
	"emp-027": {"emp-027", "박민재", "minjae@jungle.example"},
	"emp-099": {"emp-099", "홍길동", "gildong@jungle.example"},
}

// 프리즘에 한 번 돌려보낸 code. 이것과 바꿔 직원 정보를 준다.
type grant struct {
	person                       person
	redirectURI, nonce, verifier string
	expires                      time.Time
}

var (
	//go:embed home.html
	homeHTML string
	homePage = template.Must(template.New("home").Parse(homeHTML))

	consoleURL = env("CONSOLE_URL", "http://localhost:3001")
	chatURL    = env("CHAT_URL", "http://localhost:3000")
	// 등록한 주소로만 돌려보낸다. 아무 데나 보내면 남이 code를 받아 갈 수 있다.
	redirectURIs = map[string]bool{
		consoleURL + "/api/auth/company/callback": true,
		chatURL + "/api/client/company/callback":  true,
	}

	mu       sync.Mutex
	sessions = map[string]person{}
	grants   = map[string]grant{}
	tokens   = map[string]person{}
	key      *rsa.PrivateKey
)

func env(name, other string) string {
	if value := os.Getenv(name); value != "" {
		return value
	}
	return other
}

func random() string { return rand.Text() }

func b64(data []byte) string { return base64.RawURLEncoding.EncodeToString(data) }

func currentPerson(r *http.Request) *person {
	cookie, err := r.Cookie(cookieName)
	if err != nil {
		return nil
	}
	mu.Lock()
	defer mu.Unlock()
	if found, ok := sessions[cookie.Value]; ok {
		return &found
	}
	return nil
}

func showHome(w http.ResponseWriter, status int, who *person, next, message string) {
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.WriteHeader(status)
	homePage.Execute(w, map[string]any{"Person": who, "Next": next, "Error": message, "Chat": chatURL, "Console": consoleURL})
}

func login(w http.ResponseWriter, r *http.Request) {
	next := r.FormValue("next")
	who, ok := people[strings.ToLower(strings.TrimSpace(r.FormValue("no")))]
	if !ok || r.FormValue("password") != password {
		showHome(w, http.StatusUnauthorized, nil, next, "사번이나 비밀번호가 맞지 않습니다.")
		return
	}
	id := random()
	mu.Lock()
	sessions[id] = who
	mu.Unlock()
	http.SetCookie(w, &http.Cookie{Name: cookieName, Value: id, Path: "/", HttpOnly: true, SameSite: http.SameSiteLaxMode})
	// 프리즘에서 온 사람은 하던 로그인으로 돌려보낸다. 다른 사이트로는 보내지 않는다
	if !strings.HasPrefix(next, "/authorize?") {
		next = "/"
	}
	http.Redirect(w, r, next, http.StatusSeeOther)
}

func logout(w http.ResponseWriter, r *http.Request) {
	if cookie, err := r.Cookie(cookieName); err == nil {
		mu.Lock()
		delete(sessions, cookie.Value)
		mu.Unlock()
	}
	http.SetCookie(w, &http.Cookie{Name: cookieName, Path: "/", MaxAge: -1})
	http.Redirect(w, r, "/", http.StatusSeeOther)
}

// authorize는 프리즘이 보낸 직원이 누구인지 확인하고 code를 붙여 돌려보낸다.
func authorize(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	back := q.Get("redirect_uri")
	if q.Get("client_id") != clientID || !redirectURIs[back] {
		http.Error(w, "등록하지 않은 서비스이거나 돌아갈 주소가 다릅니다.", http.StatusBadRequest)
		return
	}
	if q.Get("response_type") != "code" || q.Get("code_challenge_method") != "S256" || q.Get("code_challenge") == "" {
		http.Error(w, "code와 PKCE(S256)를 써야 합니다.", http.StatusBadRequest)
		return
	}
	who := currentPerson(r)
	if who == nil {
		showHome(w, http.StatusOK, nil, "/authorize?"+r.URL.RawQuery, "")
		return
	}
	code := random()
	mu.Lock()
	grants[code] = grant{*who, back, q.Get("nonce"), q.Get("code_challenge"), time.Now().Add(time.Minute)}
	mu.Unlock()
	http.Redirect(w, r, back+"?"+url.Values{"code": {code}, "state": {q.Get("state")}}.Encode(), http.StatusSeeOther)
}

func token(w http.ResponseWriter, r *http.Request) {
	id, secret, isBasic := r.BasicAuth()
	if !isBasic {
		id, secret = r.FormValue("client_id"), r.FormValue("client_secret")
	}
	// 비밀 값 없이 PKCE만 쓰는 연결도 연습할 수 있게, 보냈을 때만 확인한다
	if id != clientID || (secret != "" && secret != clientSecret) {
		sendJSON(w, http.StatusUnauthorized, map[string]any{"error": "invalid_client"})
		return
	}
	mu.Lock()
	g, ok := grants[r.FormValue("code")]
	delete(grants, r.FormValue("code"))
	mu.Unlock()
	digest := sha256.Sum256([]byte(r.FormValue("code_verifier")))
	if !ok || time.Now().After(g.expires) || g.redirectURI != r.FormValue("redirect_uri") || g.verifier != b64(digest[:]) {
		sendJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid_grant"})
		return
	}
	access := random()
	mu.Lock()
	tokens[access] = g.person
	mu.Unlock()
	now := time.Now().Unix()
	claims := claimsOf(g.person)
	claims["iss"], claims["aud"], claims["nonce"] = issuer, clientID, g.nonce
	claims["iat"], claims["exp"] = now, now+300
	sendJSON(w, http.StatusOK, map[string]any{"access_token": access, "token_type": "Bearer", "expires_in": 300, "id_token": sign(claims)})
}

func claimsOf(who person) map[string]any {
	return map[string]any{"sub": "jungle|" + who.No, "name": who.Name, "email": who.Email, "email_verified": true, "employee_no": who.No}
}

func sign(claims map[string]any) string {
	header, _ := json.Marshal(map[string]string{"alg": "RS256", "typ": "JWT", "kid": keyID})
	body, _ := json.Marshal(claims)
	text := b64(header) + "." + b64(body)
	digest := sha256.Sum256([]byte(text))
	signature, err := rsa.SignPKCS1v15(rand.Reader, key, crypto.SHA256, digest[:])
	if err != nil {
		panic(err)
	}
	return text + "." + b64(signature)
}

func userinfo(w http.ResponseWriter, r *http.Request) {
	mu.Lock()
	who, ok := tokens[strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")]
	mu.Unlock()
	if !ok {
		sendJSON(w, http.StatusUnauthorized, map[string]any{"error": "invalid_token"})
		return
	}
	sendJSON(w, http.StatusOK, claimsOf(who))
}

func sendJSON(w http.ResponseWriter, status int, data any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	json.NewEncoder(w).Encode(data)
}

func main() {
	var err error
	if key, err = rsa.GenerateKey(rand.Reader, 2048); err != nil {
		log.Fatal(err)
	}
	http.HandleFunc("GET /{$}", func(w http.ResponseWriter, r *http.Request) {
		showHome(w, http.StatusOK, currentPerson(r), "", "")
	})
	http.HandleFunc("POST /login", login)
	http.HandleFunc("POST /logout", logout)
	http.HandleFunc("GET /authorize", authorize)
	http.HandleFunc("POST /token", token)
	http.HandleFunc("GET /userinfo", userinfo)
	http.HandleFunc("GET /jwks", func(w http.ResponseWriter, r *http.Request) {
		sendJSON(w, http.StatusOK, map[string]any{"keys": []any{map[string]string{
			"kty": "RSA", "use": "sig", "alg": "RS256", "kid": keyID,
			"n": b64(key.N.Bytes()), "e": b64(big.NewInt(int64(key.E)).Bytes()),
		}}})
	})
	http.HandleFunc("GET /.well-known/openid-configuration", func(w http.ResponseWriter, r *http.Request) {
		sendJSON(w, http.StatusOK, map[string]any{
			"issuer":                                issuer,
			"authorization_endpoint":                issuer + "/authorize",
			"token_endpoint":                        issuer + "/token",
			"userinfo_endpoint":                     issuer + "/userinfo",
			"jwks_uri":                              issuer + "/jwks",
			"response_types_supported":              []string{"code"},
			"subject_types_supported":               []string{"public"},
			"id_token_signing_alg_values_supported": []string{"RS256"},
			"token_endpoint_auth_methods_supported": []string{"client_secret_basic", "client_secret_post", "none"},
			"code_challenge_methods_supported":      []string{"S256"},
		})
	})
	log.Println("가짜 회사 홈페이지:", issuer)
	log.Fatal(http.ListenAndServe(":3002", nil))
}
