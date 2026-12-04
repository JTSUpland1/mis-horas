# Mis Horas — fast phone version

The timesheet app for the crew, served as a plain web page so it opens and saves instantly.

- **The data stays in the Google Sheet** ("Timesheets", Entries tab). This repository holds only the
  screens and code — no PINs, names or hours.
- The page talks to the existing Apps Script project through `apps-script/Api.gs`
  (a separate web-app deployment). The original Apps Script link keeps working as a fallback.
- Saves are instant: each entry is kept on the phone with a unique token and sent in the
  background, retrying until Google confirms it. The token is stored as the Entry ID, so a retry
  never creates a second row.

## Files

| File | What it is |
|---|---|
| `index.html` | The app (employee and owner screens), built from the Apps Script `Index.html` |
| `sw.js` | Offline cache so the app opens with no signal. Bump `VERSION` on every update. |
| `manifest.webmanifest`, `icon-*.png` | "Add to home screen" support |
| `apps-script/Api.gs` | Copy of the API file that lives in the Apps Script project |

## Updating

1. Change the app in Apps Script as usual (the old link and this page share the same server code).
2. Rebuild `index.html` from the exported `Index.html`, bump `VERSION` in `sw.js`, and commit.
3. If server code changed, deploy a new version of the **"Fast app API (GitHub Pages)"** deployment.
