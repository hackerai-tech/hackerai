# Stack trace on malformed export request

| Field | Value |
| --- | --- |
| Asset | https://api.example.test (scope not checked) |
| CVSS 4.0 | 6.9 Medium `CVSS:4.0/AV:N/AC:L/AT:N/PR:N/UI:N/VC:L/VI:N/VA:N/SC:N/SI:N/SA:N` |

**Impact:** The error page reveals internal file paths.

## Steps to reproduce

### Step 1: Request an export with an unknown format.

Reconstructed from the finding's evidence, not captured: check it before submitting.

**Request**

```http
GET /v1/export?format=%00 HTTP/1.1
Host: api.example.test

```

```bash
curl -i -s -g --path-as-is \
  -X 'GET' \
  'https://api.example.test/v1/export?format=%00'
```

## CVSS 4.0 basis

| Metric | Value | Basis |
| --- | --- | --- |
| Attack vector (AV) | Network | Not stated |
| Attack complexity (AC) | Low | Not stated |
| Attack requirements (AT) | None | Not stated |
| Privileges required (PR) | None | Not stated |
| User interaction (UI) | None | Not stated |
| Confidentiality, vulnerable system (VC) | Low | Not stated |
| Integrity, vulnerable system (VI) | None | Not stated |
| Availability, vulnerable system (VA) | None | Not stated |
| Confidentiality, subsequent systems (SC) | None | Not stated |
| Integrity, subsequent systems (SI) | None | Not stated |
| Availability, subsequent systems (SA) | None | Not stated |
