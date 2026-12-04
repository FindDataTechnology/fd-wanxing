# Delta: wanxing-facade — 未认证键探测的 per-IP 准入限流

## ADDED Requirements

### Requirement: Unverified caller-key probes are bounded per client address

Before the facade spends an upstream liveness probe on a presented `sk-` shaped key, it SHALL count that probe against a per-client-address admission window. Once an address exceeds the configured budget within the window, further uncached keys from it SHALL be refused with `429` plus a `Retry-After` hint and no upstream probe SHALL be issued. The budget and window SHALL be configurable by environment variable, defaulting conservatively.

#### Scenario: A random-key flood is cut off before the upstream

- **WHEN** one client address presents more distinct uncached `sk-` keys within the window than the configured budget
- **THEN** the over-budget requests are refused `429` with `Retry-After`, the upstream probe count does not exceed the budget, and no turn starts

#### Scenario: The client address is extracted safely

- **WHEN** a request carries `X-Forwarded-For`
- **THEN** the address is the rightmost entry (the nearest trusted proxy's append), falling back to the socket peer; IPv6 addresses are grouped by their /64 prefix and IPv4-mapped IPv6 addresses are treated as IPv4

#### Scenario: Cached keys are not throttled

- **WHEN** a client repeats a key whose verdict is still cached
- **THEN** the request is admitted from cache and consumes no probe budget

#### Scenario: A request without a derivable address keeps the old behavior

- **WHEN** no parseable client address can be derived from the request
- **THEN** the admission count is not applied and the pre-existing authentication behavior is retained
