# Saved test logins

The Trigger worker seals each saved login with `SAVED_LOGIN_KEYS` before it
reaches Convex. Convex stores and deletes the sealed envelope but cannot open
it, and the Next.js app never reads the keyring. A worker without a valid
keyring cannot save or load logins.

## Deploy checklist

1. Generate a keyring for the environment. Use a different one for
   Development, Preview and Production; never copy a key between them:

   ```sh
   node -e "console.log(JSON.stringify({active:'k1',keys:{k1:require('crypto').randomBytes(32).toString('hex')}}))"
   ```

2. Set it as `SAVED_LOGIN_KEYS` in the Trigger.dev dashboard for that
   environment. Vercel does not need it. For local `trigger dev`, put it in the
   worker's `.env.local`.
3. Start a new Agent run after changing it. A run that was already in progress
   when the variable changed is not a valid check.
4. Enable `saved_test_logins_v1` for a test account only.
5. Verify one save: start a Cloud run, take control of the browser, sign in on
   a test site, then exit with "Save this login". Confirm the login appears in
   Settings and loads in a new run.

## Reading a failed save

The worker's run log records each failure as
`[saved-logins] save failed: <code> (stage: <stage>)`, and the
`saved_login_save_failed` event carries the same `code` and `stage`. Neither
contains names, sites or values.

| Stage    | Meaning                                                                                                                                                           |
| -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `keys`   | `SAVED_LOGIN_KEYS` is missing or invalid on the worker. Fix the variable, then start a new run.                                                                   |
| `export` | The browser state could not be exported. Code `unavailable` means the browser had already exited; another `exit` code means the export command refused or failed. |
| `filter` | The state held nothing for the login's sites, or was too large.                                                                                                   |
| `seal`   | Encryption failed for a reason other than the keyring.                                                                                                            |
| `store`  | Convex refused the write, for example the saved login limit or a duplicate name.                                                                                  |

## Rotating keys

Add the new key to `keys`, make it `active`, and keep older keys (up to five)
while envelopes sealed with them still exist. Removing a key makes every login
sealed with it unreadable: those logins are skipped at load and must be saved
again.
