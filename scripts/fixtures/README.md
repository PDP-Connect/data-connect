# Docker Core OAuth fixture

`docker-core-smoke-cimd.json` is the client metadata document of the Docker Core
smoke test, without a key. Each run makes its own RSA key, adds the public half
as `jwks`, and serves the document from the smoke's TLS ingress at
`https://cimd.pdpp-smoke.test/`. So the container exercises the normal external
CIMD fetch, SSRF guard and `private_key_jwt` validation paths without depending
on any branch, and no private key is in the repository. The loopback redirect is
intercepted by the in-container Playwright test.

Refresh owner: DataConnect maintainers.
