# Desktop Commander V2 OAuth lane

The optional DC2 lane serves `https://cachyos-x8664.tailaa6d41.ts.net/dc2/mcp` through the existing HTTPS Funnel and OAuth gateway. It is disabled unless `DC2_ENABLED=1`. It does not change `/mcp` or `/jc/mcp`, and it does not grant ACS capabilities. Authorized DC2 sessions use the DC2 server's full mode.

Configure the existing `jace-commander-auth-proxy.service` environment file with:

```text
DC2_ENABLED=1
DC2_API_KEY_FILE=/home/jacen/.config/dc2-gateway/api-key
DC2_ALLOWED_REDIRECT_URIS=https://chatgpt.com/connector_platform_oauth_redirect
DC2_ALLOWED_CLIENT_IDS=https://chatgpt.com/oauth/client.json
```

`DC2_ALLOWED_REDIRECT_URIS` is a comma-separated list of exact, owner-approved callback URLs and is required whenever DC2 is enabled. Dynamic registration for the DC2 lane is refused unless every callback is on the list or matches Google's Connected Apps callback policy: HTTPS on one of `oauth-redirect.googleusercontent.com`, `oauth-redirect-sandbox.googleusercontent.com`, or `oauth-redirect-test.googleusercontent.com`, with exactly one path segment after `/r/` or `/a/`. This narrow Google exception exists because Gemini assigns a per-connector callback at runtime. It is accepted only when the client registers it; authorization, consent, and token exchange still require the exact stored URI, so it is not a wildcard redirect at runtime. Other hosts, lookalike domains, query strings, fragments, and additional path segments remain rejected. For ChatGPT's CIMD flow, also set `DC2_ALLOWED_CLIENT_IDS=https://chatgpt.com/oauth/client.json`. A CIMD client must be on that client-ID list **and** use the exact callback. The gateway fetches and validates the HTTPS metadata document through the connection-time SSRF guard, verifies its `client_id` and redirect URI, and selects public-client token exchange (`none`) from ChatGPT's supported methods. Its legacy `private_key_jwt` preference does not require that method when the authorization server advertises `none`. Keep the existing consent passphrase private: the gateway uses it to confirm the owner before issuing an authorization code. The current gateway binds issued tokens to its local owner subject `jacen`; it does not authenticate arbitrary Jace Auth users. Do not claim external identity verification from the consent page.

The OAuth issuer is `https://cachyos-x8664.tailaa6d41.ts.net/dc2`. Its protected resource metadata is at `/.well-known/oauth-protected-resource/dc2/mcp`; authorization server metadata is at `/.well-known/oauth-authorization-server/dc2`. The metadata advertises `/authorize`, `/token`, and `/register` with `oauth_lane=dc2` and `resource` parameters, plus `mcp` and `offline_access` scopes. Clients use authorization code with PKCE S256 and the exact resource URI. Refresh tokens rotate and retain the DC2 issuer and audience. The gateway injects the loopback Supergateway API key after bearer validation, and it strips caller-supplied API keys. The upstream remains `127.0.0.1:8026/mcp`.

RFC 9207: authorization server metadata advertises `authorization_response_iss_parameter_supported: true`; protected resource metadata identifies that same issuer. Both successful and error authorization redirects carry `iss` with the exact issuer value, regardless of whether the client supplied an `iss` request parameter.

## Staging and activation

The staged release is `/home/jacen/.local/lib/jc-gateway/staged/c0c2d38a-dc2-20261205`. It contains the gateway, workspace dependencies, a drop-in under `deployment/`, and an environment additions example. Keep the existing service environment and `DATA_DIR` so existing clients and refresh tokens remain available. Check the combined base service and drop-in with `systemd-analyze --user verify`, and run `DC2_API_KEY_FILE=/home/jacen/.config/dc2-gateway/api-key node apps/dc-mcp-gateway/test-live-dc2.mjs` from the release root. Do not enable `DC2_ENABLED` or restart the public gateway until the owner approves the exact release and callback list.

After approval, save `/home/jacen/.config/systemd/user/jace-commander-auth-proxy.service.d/99-stable-install.conf` and `/home/jacen/.config/acs/stable-install/edge.env` in a private backup. Install the reviewed drop-in as `99-stable-install.conf` and append the reviewed DC2 environment lines to the environment file. Run `systemctl --user daemon-reload && systemctl --user restart jace-commander-auth-proxy.service`. Verify `/healthz`, DC2 discovery, unauthorized 401, OAuth authorization, authenticated initialize and tools/list, and unchanged JC behavior. If any check fails, restore both saved files from the backup, run `systemctl --user daemon-reload && systemctl --user restart jace-commander-auth-proxy.service`, and repeat the previous JC smoke. Do not alter Funnel or its certificate.

## Limitations

The gateway binds MCP session IDs to owner subject and OAuth client ID in process memory. A gateway restart invalidates that mapping, so a client must initialize a new MCP session. A DC2 callback allowlist approves a client endpoint; possession of the owner consent passphrase remains the operator approval step. ChatGPT authorization has to be verified in ChatGPT after public activation.

## Validation exception: local advisor proxy test

On Node 26.14.0, `npm run check` passed 5,399 tests and failed one unrelated assertion in `packages/local-advisor/src/egress.test.ts` (`nodeWouldProxy agrees with Node's real env-proxy dispatcher`). The mismatch reproduces with `npx vitest run packages/local-advisor/src/egress.test.ts`: for `NO_PROXY=*,example.com`, `nodeWouldProxy` expects a proxied loopback request, while Node's dispatcher makes a direct request. The helper documents and implements Node 24 semantics; the host runs Node 26. This slice does not change local-advisor code or its test. Gateway tests passed 235/235, and the DC2 loopback smoke passed against the running DC2 Supergateway.
