package main

import (
	"context"
	"crypto/cipher"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

type mcpServer struct {
	ID               int64
	Name             string
	DisplayName      string
	URL              string
	AuthType         string
	AuthHeaderName   string
	CredentialScope  string // "shared" | "per_user_oauth" | "per_user_token"
	Token            string
	TokenErr         error
	UserTokenMissing bool
	ExtraHeaders     map[string]string
	Enabled          bool
	TimeoutMS        int
}

type mcpPermission struct {
	ServerID     int64
	TeamID       *int64
	APIKeyID     *int64
	AllowedTools []string
	DeniedTools  []string
	CompanyTools []string // 회사 기준에서 허용한 도구. nil이면 제한하지 않는다
	PolicyTools  []string // MCP 정책에서 고른 도구. nil이면 제한하지 않는다
	Enabled      bool
}

type mcpAuthorizedServer struct {
	Server mcpServer
	Policy mcpPermission
}

type mcpCallLog struct {
	ID           string
	RunID        string
	Caller       caller
	UserID       string
	ServerID     *int64
	ServerName   string
	ToolName     string
	Status       string
	ErrorCode    string
	PersonalInfo map[string]int
	LoggedInfo   map[string]int
	Confidential *float64 // 도구에 보낸 값과 결과의 기밀 점수(0~1) 중 높은 것. 매기지 않았으면 nil
	LatencyMS    int64
}

type listMCPServersFunc func(ctx context.Context, c caller, userID string) ([]mcpAuthorizedServer, error)
type saveMCPLogFunc func(ctx context.Context, entry mcpCallLog) error

// resolveMCPPolicy는 키 전용 > 팀 전용 > 전사(NULL) 우선순위로 서버 접근 정책을 고른다.
// 일치하는 정책이 없거나 비활성화돼 있으면 접근을 거부한다(기본 차단).
func resolveMCPPolicy(perms []mcpPermission, c caller) (mcpPermission, bool) {
	var teamMatch, globalMatch *mcpPermission
	for i := range perms {
		p := perms[i]
		if p.APIKeyID != nil && *p.APIKeyID == c.KeyID {
			if !p.Enabled {
				return mcpPermission{}, false
			}
			return p, true
		}
		if p.APIKeyID == nil && p.TeamID != nil && *p.TeamID == c.TeamID {
			cp := p
			teamMatch = &cp
		}
		if p.APIKeyID == nil && p.TeamID == nil {
			cp := p
			globalMatch = &cp
		}
	}
	if teamMatch != nil {
		if !teamMatch.Enabled {
			return mcpPermission{}, false
		}
		return *teamMatch, true
	}
	if globalMatch != nil && globalMatch.Enabled {
		return *globalMatch, true
	}
	return mcpPermission{}, false
}

// canCallMCPTool은 정책의 allowed_tools / denied_tools 기준으로 도구 실행 허용 여부를 판정한다.
// 회사 기준이나 MCP 정책에서 막은 도구와 denied_tools가 항상 우선한다.
func canCallMCPTool(p mcpPermission, toolName string) bool {
	if !p.Enabled {
		return false
	}
	if p.CompanyTools != nil && !slices.Contains(p.CompanyTools, toolName) {
		return false
	}
	if p.PolicyTools != nil && !slices.Contains(p.PolicyTools, toolName) {
		return false
	}
	if slices.Contains(p.DeniedTools, toolName) || slices.Contains(p.DeniedTools, "*") {
		return false
	}
	if len(p.AllowedTools) == 0 || slices.Contains(p.AllowedTools, "*") {
		return true
	}
	return slices.Contains(p.AllowedTools, toolName)
}

func resolveActiveAccountID(ctx context.Context, db *pgxpool.Pool, c caller, userID string) int64 {
	var id int64
	if c.AccountID != 0 {
		err := db.QueryRow(ctx, `
			SELECT id FROM login_accounts a
			WHERE id = $1 AND `+canLogIn+` AND left_at IS NULL`, c.AccountID).Scan(&id)
		if err == nil {
			return id
		}
		return 0
	}
	// 직원 사번 헤더(X-Prism-User)는 로그인한 직원 팀에 청구되는 신뢰된 서비스 키(billedToUser)에서만 허용한다.
	if c.BilledTo != billedToUser || userID == "" {
		return 0
	}
	err := db.QueryRow(ctx, `
		SELECT id FROM login_accounts a
		WHERE employee_no = lower($1) AND `+canLogIn+` AND left_at IS NULL`, userID).Scan(&id)
	if err == nil {
		return id
	}
	return 0
}

type userCredentialRow struct {
	ServerID              int64
	EncryptedAccessToken  []byte
	EncryptedRefreshToken []byte
	TokenEndpoint         *string
	OAuthClientID         *string
	ExpiresAt             *time.Time
}

func refreshUserOAuthToken(
	ctx context.Context,
	db *pgxpool.Pool,
	box cipher.AEAD,
	srv mcpServer,
	accountID int64,
	cred userCredentialRow,
) (string, error) {
	if box == nil || len(cred.EncryptedRefreshToken) == 0 || cred.TokenEndpoint == nil || cred.OAuthClientID == nil {
		return "", errors.New("리프레시 토큰 정보가 부족합니다")
	}
	refreshTok, err := openKey(box, fmt.Sprintf("mcp-user-refresh:%s:%d", srv.Name, accountID), cred.EncryptedRefreshToken)
	if err != nil {
		return "", err
	}
	form := url.Values{}
	form.Set("grant_type", "refresh_token")
	form.Set("refresh_token", refreshTok)
	form.Set("client_id", *cred.OAuthClientID)

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, *cred.TokenEndpoint, strings.NewReader(form.Encode()))
	if err != nil {
		return "", err
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	req.Header.Set("Accept", "application/json")

	client := &http.Client{
		Timeout: 10 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
	resp, err := client.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("OAuth 토큰 갱신 실패 (HTTP %d)", resp.StatusCode)
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if err != nil {
		return "", err
	}
	var parsed struct {
		AccessToken  string `json:"access_token"`
		RefreshToken string `json:"refresh_token"`
		ExpiresIn    int64  `json:"expires_in"`
	}
	if err := json.Unmarshal(body, &parsed); err != nil || strings.TrimSpace(parsed.AccessToken) == "" {
		return "", errors.New("갱신 응답에 access_token이 없습니다")
	}

	newAccess := strings.TrimSpace(parsed.AccessToken)
	sealedAccess, err := sealKey(box, fmt.Sprintf("mcp-user:%s:%d", srv.Name, accountID), newAccess)
	if err != nil {
		return newAccess, nil
	}
	var sealedRefresh []byte
	if rt := strings.TrimSpace(parsed.RefreshToken); rt != "" {
		sealedRefresh, _ = sealKey(box, fmt.Sprintf("mcp-user-refresh:%s:%d", srv.Name, accountID), rt)
	}
	var expiresAt *time.Time
	if parsed.ExpiresIn > 0 {
		t := time.Now().Add(time.Duration(parsed.ExpiresIn) * time.Second)
		expiresAt = &t
	}
	_, _ = db.Exec(ctx, `
		UPDATE mcp_user_credentials
		SET encrypted_access_token = $1,
		    encrypted_refresh_token = COALESCE($2, encrypted_refresh_token),
		    expires_at = $3,
		    updated_at = now()
		WHERE account_id = $4 AND server_id = $5`,
		sealedAccess, sealedRefresh, expiresAt, accountID, srv.ID)
	return newAccess, nil
}

func listMCPServersInDB(db *pgxpool.Pool, box cipher.AEAD) listMCPServersFunc {
	return func(ctx context.Context, c caller, userID string) ([]mcpAuthorizedServer, error) {
		rows, err := db.Query(ctx, `
			SELECT id, name, display_name, url, auth_type, auth_header_name, credential_scope,
			       encrypted_token, extra_headers, enabled, timeout_ms
			FROM mcp_servers
			WHERE enabled = true
			ORDER BY id`)
		if err != nil {
			return nil, err
		}
		defer rows.Close()

		var servers []mcpServer
		var ids []int64
		hasPerUser := false
		for rows.Next() {
			var s mcpServer
			var sealed []byte
			var extraRaw []byte
			if err := rows.Scan(&s.ID, &s.Name, &s.DisplayName, &s.URL, &s.AuthType, &s.AuthHeaderName, &s.CredentialScope, &sealed, &extraRaw, &s.Enabled, &s.TimeoutMS); err != nil {
				return nil, err
			}
			if len(extraRaw) > 0 {
				_ = json.Unmarshal(extraRaw, &s.ExtraHeaders)
			}
			if s.CredentialScope == "per_user_oauth" || s.CredentialScope == "per_user_token" {
				hasPerUser = true
			} else if s.AuthType != "none" && len(sealed) > 0 {
				if box == nil {
					s.TokenErr = errNoProviderKey
				} else {
					token, openErr := openKey(box, "mcp:"+s.Name, sealed)
					if openErr != nil {
						log.Printf("MCP 서버 토큰 복호화 실패: server=%s: %v", s.Name, openErr)
						s.TokenErr = openErr
					} else {
						s.Token = token
					}
				}
			}
			servers = append(servers, s)
			ids = append(ids, s.ID)
		}
		if err := rows.Err(); err != nil {
			return nil, err
		}
		if len(servers) == 0 {
			return nil, nil
		}

		// 직원 개인 계정(per_user_*) 서버가 있으면 요청한 직원의 암호화 토큰을 읽어 채운다.
		if hasPerUser {
			accountID := resolveActiveAccountID(ctx, db, c, userID)
			credsByServer := map[int64]userCredentialRow{}
			if accountID != 0 {
				credRows, credErr := db.Query(ctx, `
					SELECT server_id, encrypted_access_token, encrypted_refresh_token,
					       token_endpoint, oauth_client_id, expires_at
					FROM mcp_user_credentials
					WHERE account_id = $1 AND server_id = ANY($2)`, accountID, ids)
				if credErr == nil {
					for credRows.Next() {
						var cr userCredentialRow
						if scanErr := credRows.Scan(&cr.ServerID, &cr.EncryptedAccessToken, &cr.EncryptedRefreshToken, &cr.TokenEndpoint, &cr.OAuthClientID, &cr.ExpiresAt); scanErr == nil {
							credsByServer[cr.ServerID] = cr
						}
					}
					credRows.Close()
				}
			}

			for i := range servers {
				s := &servers[i]
				if s.CredentialScope != "per_user_oauth" && s.CredentialScope != "per_user_token" {
					continue
				}
				if s.AuthType == "none" {
					s.AuthType = "bearer"
				}
				cr, found := credsByServer[s.ID]
				if accountID == 0 || !found {
					s.UserTokenMissing = true
					continue
				}
				if box == nil {
					s.TokenErr = errNoProviderKey
					continue
				}
				// 만료 2분 이내이면 refresh_token으로 자동 갱신 시도
				if cr.ExpiresAt != nil && time.Until(*cr.ExpiresAt) < 2*time.Minute && len(cr.EncryptedRefreshToken) > 0 {
					if fresh, refErr := refreshUserOAuthToken(ctx, db, box, *s, accountID, cr); refErr == nil {
						s.Token = fresh
						continue
					} else {
						log.Printf("직원 MCP OAuth 토큰 자동 갱신 실패: server=%s account=%d: %v", s.Name, accountID, refErr)
					}
				}
				token, openErr := openKey(box, fmt.Sprintf("mcp-user:%s:%d", s.Name, accountID), cr.EncryptedAccessToken)
				if openErr != nil {
					log.Printf("직원 MCP 토큰 복호화 실패: server=%s account=%d: %v", s.Name, accountID, openErr)
					s.TokenErr = openErr
				} else {
					s.Token = token
				}
			}
		}

		permRows, err := db.Query(ctx, `
			SELECT server_id, team_id, api_key_id, allowed_tools, denied_tools, enabled
			FROM mcp_permissions
			WHERE server_id = ANY($1)
			  AND (team_id IS NULL OR team_id = $2)
			  AND (api_key_id IS NULL OR api_key_id = $3)`, ids, c.TeamID, c.KeyID)
		if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return nil, err
		}
		defer permRows.Close()

		permsByServer := map[int64][]mcpPermission{}
		for permRows.Next() {
			var p mcpPermission
			if err := permRows.Scan(&p.ServerID, &p.TeamID, &p.APIKeyID, &p.AllowedTools, &p.DeniedTools, &p.Enabled); err != nil {
				return nil, err
			}
			permsByServer[p.ServerID] = append(permsByServer[p.ServerID], p)
		}
		if err := permRows.Err(); err != nil {
			return nil, err
		}

		// 회사 기준에서 허용한 도구. 줄이 없는 서버는 제한하지 않는다
		companyRows, err := db.Query(ctx, `SELECT server_id, tools FROM company_policy_servers WHERE server_id = ANY($1)`, ids)
		if err != nil {
			return nil, err
		}
		companyTools := map[int64][]string{}
		var serverID int64
		var tools []string
		if _, err := pgx.ForEachRow(companyRows, []any{&serverID, &tools}, func() error {
			companyTools[serverID] = append([]string{}, tools...)
			return nil
		}); err != nil {
			return nil, err
		}

		policyTools, err := findPolicyTools(ctx, db, askerOf(c, userID))
		if err != nil {
			return nil, err
		}

		var authorized []mcpAuthorizedServer
		for _, srv := range servers {
			tools, isLimited := companyTools[srv.ID]
			if isLimited && len(tools) == 0 {
				continue // 회사에서 쓰지 않기로 한 서버
			}
			if policyTools != nil && len(policyTools[srv.ID]) == 0 {
				continue // 정책에서 고르지 않은 서버
			}
			if policy, ok := resolveMCPPolicy(permsByServer[srv.ID], c); ok {
				policy.CompanyTools, policy.PolicyTools = tools, policyTools[srv.ID]
				authorized = append(authorized, mcpAuthorizedServer{Server: srv, Policy: policy})
			}
		}
		return authorized, nil
	}
}

// findPolicyTools는 MCP 정책에서 고른 도구를 서버마다 모은다. 정책에서 도구를 제한하지 않으면 nil이다.
func findPolicyTools(ctx context.Context, db *pgxpool.Pool, who asker) (map[int64][]string, error) {
	var chosen map[int64][]string
	err := db.QueryRow(ctx, `
		SELECT CASE WHEN p.tool_mode = 'chosen' THEN COALESCE((
		       SELECT jsonb_object_agg(server_id, tools) FROM policy_tools WHERE policy_id = p.id), '{}') END
		FROM policy_line(`+policyTeam+`, 'mcp') line JOIN policies p ON p.id = line.id
		WHERE p.tool_mode <> 'follow'
		ORDER BY line.place LIMIT 1`, who.AccountID, who.EmployeeNo, who.TeamID).Scan(&chosen)
	return chosen, err
}

func saveMCPLogInDB(db *pgxpool.Pool) saveMCPLogFunc {
	return func(ctx context.Context, e mcpCallLog) error {
		personal, err := countsJSON(e.PersonalInfo)
		if err != nil {
			return err
		}
		logged, err := countsJSON(e.LoggedInfo)
		if err != nil {
			return err
		}
		_, err = db.Exec(ctx, `
			INSERT INTO mcp_call_logs (
				id, run_id, team_id, api_key_id, account_id, user_id,
				server_id, server_name, tool_name, status, error_code,
				personal_info, logged_info, latency_ms, confidential_score
			) VALUES (
				$1, NULLIF($2, ''), $3, $4, NULLIF($5::bigint, 0), NULLIF($6, ''),
				$7, $8, $9, $10, NULLIF($11, ''),
				$12::jsonb, $13::jsonb, $14, $15
			)`,
			e.ID, e.RunID, e.Caller.TeamID, e.Caller.KeyID, e.Caller.AccountID, e.UserID,
			e.ServerID, e.ServerName, e.ToolName, e.Status, e.ErrorCode,
			personal, logged, e.LatencyMS, e.Confidential)
		return err
	}
}
