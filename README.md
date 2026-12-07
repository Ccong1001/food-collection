# Dishprint data collection page

Static page for the Dishprint weighed-meal data collection. Submissions go to a Google Apps Script web app that stores them in the project's Google Drive; this repository holds only the page.

- `index.html`: the form (batches and plates, photos, consent).
- `config.js`: the submission URL.
- `validate.js`: the submission rules (generated from the Apps Script source).
- `data/foods.json`: the AUSNUT 2023 food list for the ingredient picker.

Source and tests: `cs16-web`, branch `collection-drive`, folder `collection_drive/`.
