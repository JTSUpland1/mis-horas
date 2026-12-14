# Mis Horas on Cloudflare

Same app, faster server. `public/` is the page, `functions/api.js` is the server (a line-for-line port of
the Apps Script code), and the data lives in a Cloudflare D1 database bound as `DB`.

Deployed as a Cloudflare Worker (see wrangler.jsonc): root directory `cloudflare`, deploy command `npx wrangler deploy`.


Field tickets and "Save to Google Drive" still run on Google; the Google Sheet is kept in step.
