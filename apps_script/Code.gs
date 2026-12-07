/**
 * Dishprint data collection: Google Apps Script web app.
 *
 * The static page (collection_drive/index.html) POSTs one dish per request as
 * text/plain JSON: {meta: {...}, images: [{mime, data}]}, data being base64 JPEG.
 * This script checks it, then saves photo_<n>.jpg and meta.json into a new folder
 * under the Drive folder named by the Script Property FOLDER_ID.
 *
 * Script Properties (Project Settings -> Script Properties):
 *   FOLDER_ID   id of the Drive folder that receives submissions
 *   COLLECTORS  comma-separated collector codes that may submit, e.g. "C01,C02,C03"
 *
 * Apps Script always answers HTTP 200, so the page reads the JSON body:
 *   success {submission_id, images_saved, warnings}
 *   failure {detail: "..."}
 *
 * The block between the SHARED VALIDATION markers is the only copy of the form
 * rules. tools/sync_validate.py copies it into ../validate.js for the page, and
 * tests/validate.test.js fails when the two differ. It must stay free of Apps
 * Script globals so it also runs in the browser and in Node.
 */

// ==== BEGIN SHARED VALIDATION ====
var FORM_VERSION = 'drive-2026-12-06b';
var CONSENT_VERSION = 'consent-drive-2026-12-07';
// Earlier statements still accepted: consent-drive-2026-12-06b is the same statement under the project's earlier
// name, so a page opened before the rename can still submit until it is reloaded.
var CONSENT_ALSO_ACCEPTED = ['consent-drive-2026-12-06b'];
var CONSENT_TEXT = [
  'I agree to take part in the Dishprint data collection.',
  'What is uploaded: the photos I add, my collector code, and what I enter about this dish (its name, ingredients, weights and cooking details).',
  'Purpose: the research team uses it to check and improve how Dishprint estimates food and nutrition from photos.',
  'Names, phone numbers, email addresses and other contact details are not collected. I will keep faces and other identifying details out of the photos.',
  'The data is stored in Google Drive under the project lead\'s account.',
  'I can ask the project lead to delete a submission within 30 days by quoting my collector code.'
];

var WEIGHT_STATES = [            // whole cooked weight, food in the photo (both optional)
  { value: 'weighed', label: 'Weighed' },
  { value: 'estimated', label: 'Estimated' }
];
var INGREDIENT_STATES = [        // ingredient input grams
  { value: 'weighed', label: 'Weighed' },
  { value: 'estimated', label: 'Estimated' },
  { value: 'unknown', label: 'Unknown' }
];
var SOURCES = [
  { value: 'home_cooked', label: 'Home-cooked' },
  { value: 'takeaway_restaurant', label: 'Takeaway or restaurant' },
  { value: 'packaged', label: 'Packaged / ready meal' }
];
var COOKING_METHODS = [          // what was actually done, not inferred from the dish name
  { value: 'oven_roast_bake', label: 'Oven roast or bake' },
  { value: 'grill_bbq', label: 'Grill, barbecue or BBQ' },
  { value: 'pan_fry', label: 'Pan-fry' },
  { value: 'deep_fry', label: 'Deep-fry' },
  { value: 'air_fry', label: 'Air-fry' },
  { value: 'boil', label: 'Boil' },
  { value: 'steam_microwave_poach', label: 'Steam, microwave or poach' },
  { value: 'soup', label: 'Soup' },
  { value: 'stew_curry_braise', label: 'Stew, curry or braise' },
  { value: 'stir_fry', label: 'Stir-fry (incl. fried rice, fried noodles)' },
  { value: 'one_pot_rice', label: 'One-pot rice (risotto, pilaf, paella)' },
  { value: 'baked_dessert', label: 'Baked dessert' },
  { value: 'no_cooking', label: 'No cooking' },
  { value: 'other', label: 'Other (describe)' }
];
// Share of the whole pot, tray or bought item that is in the photo. 'other' lets the
// collector type any numerator and denominator.
var SHARE_OPTIONS = [
  { value: '1/1', label: 'All', numerator: 1, denominator: 1 },
  { value: '1/2', label: '1/2', numerator: 1, denominator: 2 },
  { value: '1/3', label: '1/3', numerator: 1, denominator: 3 },
  { value: '1/4', label: '1/4', numerator: 1, denominator: 4 },
  { value: '1/5', label: '1/5', numerator: 1, denominator: 5 },
  { value: '1/6', label: '1/6', numerator: 1, denominator: 6 },
  { value: '1/8', label: '1/8', numerator: 1, denominator: 8 },
  { value: 'other', label: 'Other' }
];
var PHOTO_RULE = 'photo 1 required, without the card, at the usual casual angle; photos 2-6 optional, with the card';

var LIMITS = {
  minPhotos: 1,
  maxPhotos: 6,
  maxIngredients: 60,
  maxGrams: 50000,
  maxDenominator: 100,
  maxImageBytes: 10 * 1024 * 1024,
  maxRequestBytes: 40 * 1024 * 1024,
  dishName: 200,
  rawText: 300,
  note: 300,
  otherMethod: 100,
  comment: 1000
};

// Codes are anonymous: letters, digits, '-' and '_' only, so they are safe in folder names.
var CODE_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;
// <collector>-<yyyymmdd>-d<4 chars>
var DISH_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}-\d{8}-d[a-z0-9]{4}$/;
var FOOD_KEY_RE = /^F\d{6}$/;

function optionValues_(options) {
  return options.map(function (o) { return o.value; });
}

function optionLabel_(options, value) {
  for (var i = 0; i < options.length; i++) if (options[i].value === value) return options[i].label;
  return value;
}

function isPlainObject_(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function text_(v) {
  return typeof v === 'string' ? v.trim() : '';
}

function isBlank_(v) {
  return v === null || v === undefined || v === '';
}

/**
 * Check one weight and its state. Rules:
 * - a required weight always needs its state; an optional one needs it only when grams are entered;
 *   the state is never assumed;
 * - emptyState ("unknown", ingredient rows only) means the grams stay empty (never 0);
 *   an optional weight that was not taken is simply left empty, grams and state;
 * - weighed or estimated needs the grams; 0 g is accepted only where allowZero
 *   (ingredient rows) and is reported as a warning, because 0 is never a default.
 */
function checkWeight_(errors, warnings, where, grams, state, options, emptyState, allowZero, required) {
  var states = optionValues_(options);
  var labels = options.map(function (o) { return '"' + o.label + '"'; }).join(', ');
  var orEmpty = emptyState ? ', or mark the weight "' + optionLabel_(options, emptyState) + '"'
    : ', or leave both the grams and how they were obtained empty';
  if (isBlank_(state)) {
    if (required) {
      errors.push(where + ': choose how the weight was obtained (' + labels + ').');
    } else if (!isBlank_(grams)) {
      errors.push(where + ': grams are entered, so also choose how the weight was obtained (' + labels + ').');
    }
    return;
  }
  if (states.indexOf(state) < 0) {
    errors.push(where + ': unknown weight state "' + state + '".');
    return;
  }
  if (emptyState && state === emptyState) {
    if (!isBlank_(grams)) {
      errors.push(where + ': the weight is marked "' + optionLabel_(options, emptyState) + '", so leave the grams empty (do not enter 0).');
    }
    return;
  }
  if (isBlank_(grams)) {
    errors.push(where + ': enter the grams' + orEmpty + '.');
    return;
  }
  if (typeof grams !== 'number' || !isFinite(grams)) {
    errors.push(where + ': the grams must be a number.');
    return;
  }
  if (grams < 0) {
    errors.push(where + ': the grams cannot be negative.');
  } else if (grams === 0) {
    if (allowZero) {
      warnings.push(where + ': recorded as 0 g (' + optionLabel_(options, state).toLowerCase() + '). Accepted, but check it: 0 is only for something really weighed or estimated as nothing.');
    } else {
      errors.push(where + ': the weight must be more than 0 g' + orEmpty + '.');
    }
  } else if (grams > LIMITS.maxGrams) {
    errors.push(where + ': ' + grams + ' g is more than ' + LIMITS.maxGrams + ' g. Please check the units (grams, not millilitres or kilograms).');
  }
}

function checkIngredients_(errors, warnings, rows, home) {
  if (!Array.isArray(rows)) {
    errors.push('Ingredients: the list is not readable. Reload the page.');
    return;
  }
  if (home && rows.length < 1) {
    errors.push('Home-cooked: add at least one ingredient.');
    return;
  }
  if (rows.length > LIMITS.maxIngredients) {
    errors.push('At most ' + LIMITS.maxIngredients + ' ingredients per dish.');
    return;
  }
  var withGrams = 0;
  rows.forEach(function (row, j) {
    var w = 'Ingredient ' + (j + 1);
    if (!isPlainObject_(row)) {
      errors.push(w + ': the row is not readable.');
      return;
    }
    var raw = text_(row.raw_text);
    if (raw.length > LIMITS.rawText) errors.push(w + ': the wording must be at most ' + LIMITS.rawText + ' characters.');
    if (!raw && home) {
      errors.push(w + ': write the ingredient as the recipe says it, or as you would say it (e.g. "2 medium onions", "oil for frying").');
    }
    var canonical = text_(row.canonical);
    var note = text_(row.note);
    if (note.length > LIMITS.note) errors.push(w + ': the note must be at most ' + LIMITS.note + ' characters.');
    if (!canonical && !note) {
      errors.push(w + ': choose an AUSNUT food, or describe the food in the note if it is not in the list.');
    }
    if (!isBlank_(row.food_key)) {
      if (!FOOD_KEY_RE.test(String(row.food_key))) errors.push(w + ': "' + row.food_key + '" is not an AUSNUT food key.');
      else if (!canonical) errors.push(w + ': an AUSNUT description was given without its food name.');
    }
    if (text_(row.food_name).length > LIMITS.dishName) errors.push(w + ': the AUSNUT food name is too long.');
    checkWeight_(errors, warnings, w, row.grams, row.grams_state, INGREDIENT_STATES, 'unknown', true, true);
    if (row.grams_state !== 'unknown' && typeof row.grams === 'number' && row.grams > 0) withGrams++;
    if (typeof row.drained !== 'boolean') errors.push(w + ': "Drained" must be ticked or unticked.');
    if (typeof row.bone_skin !== 'boolean') errors.push(w + ': "Weighed with bone or skin" must be ticked or unticked.');
  });
  if (home && rows.length && !withGrams) {
    errors.push('Home-cooked: enter the grams (weighed or estimated) of at least one ingredient.');
  }
}

/** Share of the whole pot, tray or item in the photo: {numerator, denominator, value}, value in (0, 1]. */
function checkShare_(errors, share) {
  var where = 'Share in the photo';
  if (!isPlainObject_(share)) {
    errors.push(where + ': choose how much of the whole pot, tray or item is in the photo (All, 1/2, 1/3 ... or Other).');
    return;
  }
  var n = share.numerator;
  var d = share.denominator;
  var isCount = function (x) { return typeof x === 'number' && isFinite(x) && Math.floor(x) === x && x >= 1; };
  if (!isCount(n) || !isCount(d)) {
    errors.push(where + ': enter whole numbers of at least 1 above and below the line (e.g. 2 of 5).');
    return;
  }
  if (d > LIMITS.maxDenominator) {
    errors.push(where + ': the bottom number must be at most ' + LIMITS.maxDenominator + '.');
    return;
  }
  if (n > d) {
    errors.push(where + ': the share cannot be more than the whole (the top number must not be bigger than the bottom one).');
    return;
  }
  if (typeof share.value !== 'number' || Math.abs(share.value - n / d) > 1e-9) {
    errors.push('Form error: the share value does not match ' + n + '/' + d + '. Reload the page.');
  }
}

/**
 * Validate the meta object of one submission (one dish).
 * Pure: no Apps Script, browser or Node globals. Returns {errors: [...], warnings: [...]};
 * the submission is accepted when errors is empty. Warnings are saved with it.
 */
function validate(meta) {
  var errors = [];
  var warnings = [];
  if (!isPlainObject_(meta)) {
    return { errors: ['The submission is empty or could not be read.'], warnings: warnings };
  }
  if (meta.form_version !== FORM_VERSION) {
    errors.push('This form is out of date (expected version ' + FORM_VERSION + '). Reload the page and try again.');
  }

  var collector = text_(meta.collector_id);
  var collectorOk = CODE_RE.test(collector);   // the dish ID is only checked once the code itself is valid
  if (!collector) errors.push('Collector code is required.');
  else if (!collectorOk) errors.push('Collector code: use only letters, numbers, "-" and "_" (at most 32 characters).');

  if (!isPlainObject_(meta.consent) || meta.consent.given !== true) {
    errors.push('Please read the consent statement and tick the box before submitting.');
  } else if (meta.consent.version !== CONSENT_VERSION && CONSENT_ALSO_ACCEPTED.indexOf(meta.consent.version) < 0) {
    errors.push('The consent statement has changed. Reload the page, read it again and tick the box.');
  }
  if (typeof meta.prefilled_from_analysis !== 'boolean') {
    errors.push('Form error: prefilled_from_analysis must be true or false. Reload the page.');
  }

  // The dish: the food in the photo, plus the whole pot, tray or bought item it came from.
  var dish = meta.dish;
  if (!isPlainObject_(dish)) {
    errors.push('The dish details are missing.');
  } else {
    var dishId = text_(dish.dish_id);
    if (!collectorOk) {
      // reported above
    } else if (!DISH_ID_RE.test(dishId)) errors.push('Form error: the dish ID is missing or malformed. Reload the page.');
    else if (dishId.indexOf(collector + '-') !== 0) errors.push('Form error: the dish ID does not match the collector code. Reload the page.');

    var name = text_(dish.dish_name);
    if (!name) errors.push('Enter the dish name (what you would call it).');
    else if (name.length > LIMITS.dishName) errors.push('The dish name must be at most ' + LIMITS.dishName + ' characters.');

    var source = dish.source;
    if (optionValues_(SOURCES).indexOf(source) < 0) {
      errors.push('Choose where the food came from (home-cooked, takeaway or restaurant, or packaged).');
    }
    var home = source === 'home_cooked';

    var method = dish.cooking_method;
    if (isBlank_(method)) {
      if (home) errors.push('Choose the cooking method (what you actually did).');
    } else if (optionValues_(COOKING_METHODS).indexOf(method) < 0) {
      errors.push('Unknown cooking method "' + method + '".');
    } else if (method === 'other') {
      var other = text_(dish.cooking_method_other);
      if (!other) errors.push('Describe the cooking method you chose as "Other".');
      else if (other.length > LIMITS.otherMethod) errors.push('The cooking method description must be at most ' + LIMITS.otherMethod + ' characters.');
    }

    checkIngredients_(errors, warnings, dish.ingredients, home);
    checkShare_(errors, dish.share_in_photo);

    checkWeight_(errors, warnings, 'Whole cooked weight', dish.cooked_weight_g, dish.cooked_weight_state,
      WEIGHT_STATES, null, false, false);
    checkWeight_(errors, warnings, 'Food in the photo', dish.photo_food_weight_g, dish.photo_food_weight_state,
      WEIGHT_STATES, null, false, false);
    if (typeof dish.cooked_weight_g === 'number' && typeof dish.photo_food_weight_g === 'number'
        && dish.cooked_weight_g > 0 && dish.photo_food_weight_g > dish.cooked_weight_g) {
      warnings.push('More food is in the photo (' + dish.photo_food_weight_g + ' g) than in the whole pot, tray or item (' + dish.cooked_weight_g + ' g).');
    }

    if (!isBlank_(dish.comment)) {
      if (typeof dish.comment !== 'string') errors.push('Form error: the comment must be text. Reload the page.');
      else if (dish.comment.length > LIMITS.comment) errors.push('The comment must be at most ' + LIMITS.comment + ' characters (it has ' + dish.comment.length + ').');
    }
  }

  // Photos: 1 to 6. Photo 1 is without the card, photos 2-6 with it.
  var photos = meta.photos;
  if (!Array.isArray(photos) || photos.length < LIMITS.minPhotos || photos.length > LIMITS.maxPhotos) {
    errors.push('Add ' + LIMITS.minPhotos + ' to ' + LIMITS.maxPhotos + ' photos (you have ' + (Array.isArray(photos) ? photos.length : 0) + '). Photo 1, without the card, is required.');
  } else {
    photos.forEach(function (p, i) {
      if (!isPlainObject_(p) || p.with_card !== (i > 0)) {
        errors.push('Photo ' + (i + 1) + ': form error in the card flag (photo 1 is without the card, photos 2-6 with it). Reload the page.');
      }
    });
  }
  return { errors: errors, warnings: warnings };
}

/** Decoded size of a base64 string, in bytes. */
function base64Bytes_(data) {
  var pad = data.slice(-2) === '==' ? 2 : (data.slice(-1) === '=' ? 1 : 0);
  return Math.floor(data.length * 3 / 4) - pad;
}

/**
 * Check the uploaded images against meta.photos. Pure, like validate().
 * Returns {errors: [...], sizes: [bytes per image]}.
 */
function checkImages(images, meta) {
  var errors = [];
  var sizes = [];
  var expected = meta && Array.isArray(meta.photos) ? meta.photos.length : null;
  if (!Array.isArray(images)) {
    return { errors: ['The photos are missing from the upload.'], sizes: sizes };
  }
  if (expected !== null && images.length !== expected) {
    errors.push('The upload has ' + images.length + ' photos but the form describes ' + expected + '. Reload the page and try again.');
  }
  images.forEach(function (img, i) {
    var where = 'Photo ' + (i + 1);
    if (!isPlainObject_(img) || typeof img.data !== 'string' || !img.data) {
      errors.push(where + ': the photo data is missing.');
      sizes.push(0);
      return;
    }
    if (img.mime !== 'image/jpeg') errors.push(where + ': only JPEG photos are accepted (the page converts photos automatically).');
    if (img.data.slice(0, 4) !== '/9j/' || !/^[A-Za-z0-9+\/]+={0,2}$/.test(img.data)) {
      errors.push(where + ': the file is not a readable JPEG photo.');
    }
    var bytes = base64Bytes_(img.data);
    sizes.push(bytes);
    if (bytes > LIMITS.maxImageBytes) errors.push(where + ': the photo is larger than 10 MB.');
  });
  return { errors: errors, sizes: sizes };
}
// ==== END SHARED VALIDATION ====

// ---- Server-only helpers (pure; tested in Node too) ----

/** Split the COLLECTORS property ("C01, C02,C03") into a list of codes. */
function parseCollectors(csv) {
  return String(csv || '').split(/[,\s]+/).map(function (s) { return s.trim(); }).filter(Boolean);
}

/**
 * Everything the server checks before saving: request size, form rules, collector code, images.
 * body is the parsed request; requestChars its length. Returns {errors, warnings, sizes}.
 */
function checkSubmission(body, collectorsCsv, requestChars) {
  if (requestChars > LIMITS.maxRequestBytes) {
    return { errors: ['The upload is larger than 40 MB. Remove a photo and try again.'], warnings: [], sizes: [] };
  }
  if (!isPlainObject_(body) || !isPlainObject_(body.meta)) {
    return { errors: ['The submission is empty or could not be read.'], warnings: [], sizes: [] };
  }
  var v = validate(body.meta);
  var errors = v.errors.slice();
  var collector = text_(body.meta.collector_id);
  var allowed = parseCollectors(collectorsCsv);
  if (allowed.length === 0) {
    errors.unshift('The collection service is not set up yet (no collector codes). Please tell the project lead.');
  } else if (collector && allowed.indexOf(collector) < 0) {
    errors.unshift('Collector code "' + collector + '" is not recognised. Check the code you were given (codes are case-sensitive).');
  }
  var img = checkImages(body.images, body.meta);
  return { errors: errors.concat(img.errors), warnings: v.warnings, sizes: img.sizes };
}

function folderName(stamp, collector, dishId) {
  return stamp + '_' + collector + '_' + dishId;
}

// ---- Apps Script entry points ----

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

function doGet() {
  var props = PropertiesService.getScriptProperties();
  return json_({
    ok: true,
    service: 'Dishprint data collection',
    consent_version: CONSENT_VERSION,
    form_version: FORM_VERSION,
    configured: Boolean(props.getProperty('FOLDER_ID')) && parseCollectors(props.getProperty('COLLECTORS')).length > 0,
    time: new Date().toISOString()
  });
}

/** At most 3 accepted submissions per collector per rolling minute. Call while holding the script lock. */
function rateLimited_(cache, collector) {
  var key = 'rate_' + collector;
  var now = Date.now();
  var events = [];
  try { events = JSON.parse(cache.get(key) || '[]'); } catch (e) { events = []; }
  events = events.filter(function (t) { return t > now - 60000; });
  if (events.length >= 3) return true;
  events.push(now);
  cache.put(key, JSON.stringify(events), 120);
  return false;
}

function doPost(e) {
  try {
    var raw = e && e.postData ? String(e.postData.contents || '') : '';
    if (!raw) return json_({ detail: 'The request was empty.' });
    if (raw.length > LIMITS.maxRequestBytes) {
      return json_({ detail: 'The upload is larger than 40 MB. Remove a photo and try again.' });
    }
    var body;
    try {
      body = JSON.parse(raw);
    } catch (err) {
      return json_({ detail: 'The request could not be read (not valid JSON).' });
    }

    var props = PropertiesService.getScriptProperties();
    var folderId = props.getProperty('FOLDER_ID');
    if (!folderId) {
      return json_({ detail: 'The collection service is not set up yet (FOLDER_ID is missing). Please tell the project lead.' });
    }
    var check = checkSubmission(body, props.getProperty('COLLECTORS'), raw.length);
    if (check.errors.length) return json_({ detail: check.errors.join('\n'), errors: check.errors });

    var meta = body.meta;
    var collector = text_(meta.collector_id);
    var dishId = text_(meta.dish.dish_id);
    var cache = CacheService.getScriptCache();
    var doneKey = 'dish_done_' + dishId;
    var busyKey = 'dish_busy_' + dishId;
    var tz = Session.getScriptTimeZone();
    var now = new Date();
    var stamp = Utilities.formatDate(now, tz, 'yyyyMMdd-HHmmss');
    var submissionId = Utilities.getUuid().replace(/-/g, '').slice(0, 12);
    var name = folderName(stamp, collector, dishId);
    var folder;

    // Lock only the short part: duplicate check, rate limit, folder creation.
    var lock = LockService.getScriptLock();
    if (!lock.tryLock(20000)) {
      return json_({ detail: 'The server is busy. Please wait a few seconds and submit again.' });
    }
    try {
      var done = cache.get(doneKey);
      if (done) {
        // A retry of a dish that was already saved (e.g. the first reply was lost).
        var prev = JSON.parse(done);
        prev.duplicate = true;
        return json_(prev);
      }
      if (cache.get(busyKey)) {
        return json_({ detail: 'This dish is still being saved from an earlier attempt. Wait a minute, then submit again.' });
      }
      if (rateLimited_(cache, collector)) {
        return json_({ detail: 'Too many submissions from collector code ' + collector + ' in the last minute (limit 3). Please wait a minute and try again.' });
      }
      cache.put(busyKey, '1', 360);
      folder = DriveApp.getFolderById(folderId).createFolder(name);
    } finally {
      lock.releaseLock();
    }

    try {
      var records = body.images.map(function (img, i) {
        var filename = 'photo_' + (i + 1) + '.jpg';
        var bytes = Utilities.base64Decode(img.data);
        folder.createFile(Utilities.newBlob(bytes, 'image/jpeg', filename));
        return { filename: filename, with_card: meta.photos[i].with_card, mime: 'image/jpeg', bytes: bytes.length };
      });
      var stored = {
        submission_id: submissionId,
        folder: name,
        saved_at: now.toISOString(),
        saved_at_local: Utilities.formatDate(now, tz, "yyyy-MM-dd'T'HH:mm:ssXXX"),
        server_time_zone: tz,
        photo_rule_shown: PHOTO_RULE,
        warnings: check.warnings,
        images: records,
        meta: meta
      };
      folder.createFile('meta.json', JSON.stringify(stored, null, 2), 'application/json');
    } catch (err) {
      cache.remove(busyKey);
      try { folder.setTrashed(true); } catch (ignored) { /* keep the original error */ }
      throw err;
    }

    var result = { submission_id: submissionId, images_saved: body.images.length, warnings: check.warnings };
    cache.put(doneKey, JSON.stringify(result), 21600);
    cache.remove(busyKey);
    return json_(result);
  } catch (err) {
    return json_({ detail: 'The server could not save the submission (' + (err && err.message ? err.message : err)
      + '). Please try again; if it keeps failing, tell the project lead.' });
  }
}
