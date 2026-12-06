/**
 * VRI-Food data collection: Google Apps Script web app.
 *
 * The static page (collection_drive/index.html) POSTs one plate per request as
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
var FORM_VERSION = 'drive-2026-12-06';
var CONSENT_VERSION = 'consent-drive-2026-12-06';
var CONSENT_TEXT = [
  'I agree to take part in the VRI-Food data collection.',
  'What is uploaded: the photos I add, my collector and household codes, and what I enter about this meal (dish names, ingredients, weights and cooking details).',
  'Purpose: the research team uses it to check and improve how VRI-Food estimates food and nutrition from photos.',
  'Names, phone numbers, email addresses and other contact details are not collected. I will keep faces and other identifying details out of the photos.',
  'The data is stored in Google Drive under the project lead\'s account.',
  'I can ask the project lead to delete a submission within 30 days by quoting my collector code.'
];

var WEIGHT_STATES = [            // plate, whole-batch cooked weight, amount on the plate
  { value: 'weighed', label: 'Weighed' },
  { value: 'estimated', label: 'Estimated' },
  { value: 'not_measured', label: 'Not measured' }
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
var COOKING_METHODS = [          // protocol section 3: what was actually done, not inferred from the dish name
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
var PHOTO_SCOPES = [
  { value: 'this_plate', label: 'This plate' },
  { value: 'several_plates', label: 'Several plates' },
  { value: 'whole_pot', label: 'Whole pot / batch' }
];
var PHOTO_RULE = 'photo 1 without the card, at the usual casual angle; photos 2-6 with the card';

var LIMITS = {
  minPhotos: 2,
  maxPhotos: 6,
  maxComponents: 8,
  maxIngredients: 60,
  maxGrams: 50000,
  maxImageBytes: 10 * 1024 * 1024,
  maxRequestBytes: 40 * 1024 * 1024,
  dishName: 200,
  rawText: 300,
  note: 300,
  otherMethod: 100
};

// Codes are anonymous: letters, digits, '-' and '_' only, so they are safe in folder names.
var CODE_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;
// <collector>-<yyyymmdd>-<4 chars>; a plate adds 'p' before the 4 chars.
var BATCH_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}-\d{8}-[a-z0-9]{4}$/;
var PLATE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}-\d{8}-p[a-z0-9]{4}$/;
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
 * - the state must always be chosen when the weight is required; it is never assumed;
 * - "not measured" / "unknown" means the grams stay empty (never 0);
 * - weighed or estimated needs the grams; 0 g is accepted only where allowZero
 *   (ingredient rows) and is reported as a warning, because 0 is never a default.
 */
function checkWeight_(errors, warnings, where, grams, state, options, emptyState, allowZero, required) {
  var states = optionValues_(options);
  var labels = options.map(function (o) { return '"' + o.label + '"'; }).join(', ');
  var emptyLabel = optionLabel_(options, emptyState);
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
  if (state === emptyState) {
    if (!isBlank_(grams)) {
      errors.push(where + ': the weight is marked "' + emptyLabel + '", so leave the grams empty (do not enter 0).');
    }
    return;
  }
  if (isBlank_(grams)) {
    errors.push(where + ': enter the grams, or mark the weight "' + emptyLabel + '".');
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
      errors.push(where + ': the weight must be more than 0 g, or mark it "' + emptyLabel + '".');
    }
  } else if (grams > LIMITS.maxGrams) {
    errors.push(where + ': ' + grams + ' g is more than ' + LIMITS.maxGrams + ' g. Please check the units (grams, not millilitres or kilograms).');
  }
}

function checkBatch_(errors, warnings, where, batch) {
  if (!isPlainObject_(batch)) {
    errors.push(where + ': the batch details are missing.');
    return;
  }
  var dish = text_(batch.dish_name);
  if (!dish) errors.push(where + ': enter the dish name (what you would call it).');
  else if (dish.length > LIMITS.dishName) errors.push(where + ': the dish name must be at most ' + LIMITS.dishName + ' characters.');

  var source = batch.source;
  if (optionValues_(SOURCES).indexOf(source) < 0) {
    errors.push(where + ': choose where the food came from (home-cooked, takeaway or restaurant, or packaged).');
  }
  var home = source === 'home_cooked';

  var method = batch.cooking_method;
  if (isBlank_(method)) {
    if (home) errors.push(where + ': choose the cooking method (what you actually did).');
  } else if (optionValues_(COOKING_METHODS).indexOf(method) < 0) {
    errors.push(where + ': unknown cooking method "' + method + '".');
  } else if (method === 'other') {
    var other = text_(batch.cooking_method_other);
    if (!other) errors.push(where + ': describe the cooking method you chose as "Other".');
    else if (other.length > LIMITS.otherMethod) errors.push(where + ': the cooking method description must be at most ' + LIMITS.otherMethod + ' characters.');
  }

  checkWeight_(errors, warnings, where + ', whole-batch cooked weight', batch.cooked_weight_g, batch.cooked_weight_state,
    WEIGHT_STATES, 'not_measured', false, true);

  if (typeof batch.drained !== 'boolean' && !(batch.drained === null && !home)) {
    errors.push(where + ': answer whether any liquid or oil was poured off before weighing (yes or no).');
  }
  if (typeof batch.evenly_mixed !== 'boolean') {
    errors.push(where + ': answer whether the batch is evenly mixed (yes or no).');
  }

  var rows = batch.ingredients;
  if (!Array.isArray(rows) || rows.length < 1) {
    errors.push(where + ': add at least one ingredient.');
    return;
  }
  if (rows.length > LIMITS.maxIngredients) {
    errors.push(where + ': at most ' + LIMITS.maxIngredients + ' ingredients per batch.');
    return;
  }
  rows.forEach(function (row, j) {
    var w = where + ', ingredient ' + (j + 1);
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
    if (typeof row.drained !== 'boolean') errors.push(w + ': "Drained" must be ticked or unticked.');
    if (typeof row.bone_skin !== 'boolean') errors.push(w + ': "Weighed with bone or skin" must be ticked or unticked.');
  });
}

/**
 * Validate the meta object of one submission (one plate).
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
  var collectorOk = CODE_RE.test(collector);   // IDs are only checked once the code itself is valid
  if (!collector) errors.push('Collector code is required.');
  else if (!CODE_RE.test(collector)) errors.push('Collector code: use only letters, numbers, "-" and "_" (at most 32 characters).');
  var household = text_(meta.household_id);
  if (!household) errors.push('Household code is required (people who live together use the same household code).');
  else if (!CODE_RE.test(household)) errors.push('Household code: use only letters, numbers, "-" and "_" (at most 32 characters).');

  if (!isPlainObject_(meta.consent) || meta.consent.given !== true) {
    errors.push('Please read the consent statement and tick the box before submitting.');
  } else if (meta.consent.version !== CONSENT_VERSION) {
    errors.push('The consent statement has changed. Reload the page, read it again and tick the box.');
  }
  if (typeof meta.prefilled_from_analysis !== 'boolean') {
    errors.push('Form error: prefilled_from_analysis must be true or false. Reload the page.');
  }

  // The plate: one eating occasion.
  var plate = meta.plate;
  if (!isPlainObject_(plate)) {
    errors.push('The plate details are missing.');
    plate = {};
  } else {
    var plateId = text_(plate.plate_id);
    if (!collectorOk) {
      // reported above
    } else if (!PLATE_ID_RE.test(plateId)) errors.push('Form error: the plate ID is missing or malformed. Reload the page.');
    else if (plateId.indexOf(collector + '-') !== 0) errors.push('Form error: the plate ID does not match the collector code. Reload the page.');
    checkWeight_(errors, warnings, 'Plate weight', plate.weight_g, plate.weight_state, WEIGHT_STATES, 'not_measured', false, true);
  }

  // Components: each one is a new batch recorded in full, or a link to an earlier batch.
  var comps = meta.components;
  var batchIds = [];
  if (!Array.isArray(comps) || comps.length < 1) {
    errors.push('Add at least one component (the food on this plate).');
    comps = [];
  } else if (comps.length > LIMITS.maxComponents) {
    errors.push('At most ' + LIMITS.maxComponents + ' components per plate.');
    comps = [];
  }
  comps.forEach(function (comp, i) {
    var where = 'Component ' + (i + 1);
    if (!isPlainObject_(comp)) {
      errors.push(where + ': not readable.');
      return;
    }
    var kind = comp.kind;
    if (kind !== 'new_batch' && kind !== 'reuse_batch') {
      errors.push(where + ': choose "New batch" or "Earlier batch (leftovers)".');
      return;
    }
    var bid = text_(comp.batch_id);
    if (!bid && kind === 'new_batch' && !collectorOk) {
      // the new batch ID is generated from the collector code, reported above
    } else if (!bid) {
      errors.push(where + ': no batch is linked. ' + (kind === 'reuse_batch'
        ? 'Choose the earlier batch from the list.' : 'Reload the page to generate a batch ID.'));
    } else if (!BATCH_ID_RE.test(bid)) {
      errors.push(where + ': "' + bid + '" is not a valid batch ID.');
    } else if (kind === 'new_batch' && collectorOk && bid.indexOf(collector + '-') !== 0) {
      errors.push(where + ': the new batch ID does not match the collector code. Reload the page.');
    } else if (batchIds.indexOf(bid) >= 0) {
      errors.push(where + ': batch ' + bid + ' is already used by another component on this plate.');
    }
    if (bid) batchIds.push(bid);

    if (kind === 'new_batch') {
      checkBatch_(errors, warnings, where, comp.batch);
    } else {
      if (!isBlank_(comp.batch)) errors.push(where + ': an earlier batch must not repeat its details; only link its batch ID.');
      if (text_(comp.reused_dish_name).length > LIMITS.dishName) errors.push(where + ': the dish name is too long.');
    }

    // Grams taken onto this plate: needed when the plate is assembled from separately
    // cooked components; optional for a single evenly mixed batch.
    var mixedSingle = comps.length === 1 && !(kind === 'new_batch' && isPlainObject_(comp.batch) && comp.batch.evenly_mixed === false);
    var portionRequired = !mixedSingle;
    if (portionRequired && isBlank_(comp.portion_state)) {
      errors.push(where + ', amount on this plate: ' + (comps.length > 1
        ? 'this plate has separately cooked components, so record how much of each went on the plate'
        : 'the batch is not evenly mixed, so record how much of it went on the plate')
        + ' (or mark it "Not measured").');
    } else {
      checkWeight_(errors, warnings, where + ', amount on this plate', comp.portion_g, comp.portion_state,
        WEIGHT_STATES, 'not_measured', false, portionRequired);
    }
    if (kind === 'new_batch' && isPlainObject_(comp.batch) && comp.portion_state === 'weighed'
        && comp.batch.cooked_weight_state === 'weighed' && typeof comp.portion_g === 'number'
        && typeof comp.batch.cooked_weight_g === 'number' && comp.portion_g > comp.batch.cooked_weight_g) {
      warnings.push(where + ': more is on the plate (' + comp.portion_g + ' g) than the whole cooked batch (' + comp.batch.cooked_weight_g + ' g).');
    }
  });

  // Photos: 2 to 6, each tagged with its scope; a whole-pot photo names its batch.
  var photos = meta.photos;
  if (!Array.isArray(photos) || photos.length < LIMITS.minPhotos || photos.length > LIMITS.maxPhotos) {
    errors.push('Add ' + LIMITS.minPhotos + ' to ' + LIMITS.maxPhotos + ' photos (you have ' + (Array.isArray(photos) ? photos.length : 0) + ').');
  } else {
    photos.forEach(function (p, i) {
      var where = 'Photo ' + (i + 1);
      if (!isPlainObject_(p)) {
        errors.push(where + ': not readable.');
        return;
      }
      if (optionValues_(PHOTO_SCOPES).indexOf(p.scope) < 0) {
        errors.push(where + ': choose what the photo shows (this plate, several plates, or the whole pot).');
      }
      var pb = text_(p.batch_id);
      if (p.scope === 'whole_pot' && !pb) {
        errors.push(where + ': a whole-pot photo must say which batch it shows.');
      } else if (pb && batchIds.indexOf(pb) < 0) {
        errors.push(where + ': batch ' + pb + ' is not one of the components on this plate.');
      }
      if (p.with_card !== (i > 0)) {
        errors.push(where + ': form error in the card flag (photo 1 is without the card, photos 2-6 with it). Reload the page.');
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

function folderName(stamp, collector, plateId) {
  return stamp + '_' + collector + '_' + plateId;
}

// ---- Apps Script entry points ----

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

function doGet() {
  var props = PropertiesService.getScriptProperties();
  return json_({
    ok: true,
    service: 'VRI-Food data collection',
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
    var plateId = text_(meta.plate.plate_id);
    var cache = CacheService.getScriptCache();
    var doneKey = 'plate_done_' + plateId;
    var busyKey = 'plate_busy_' + plateId;
    var tz = Session.getScriptTimeZone();
    var now = new Date();
    var stamp = Utilities.formatDate(now, tz, 'yyyyMMdd-HHmmss');
    var submissionId = Utilities.getUuid().replace(/-/g, '').slice(0, 12);
    var name = folderName(stamp, collector, plateId);
    var folder;

    // Lock only the short part: duplicate check, rate limit, folder creation.
    var lock = LockService.getScriptLock();
    if (!lock.tryLock(20000)) {
      return json_({ detail: 'The server is busy. Please wait a few seconds and submit again.' });
    }
    try {
      var done = cache.get(doneKey);
      if (done) {
        // A retry of a plate that was already saved (e.g. the first reply was lost).
        var prev = JSON.parse(done);
        prev.duplicate = true;
        return json_(prev);
      }
      if (cache.get(busyKey)) {
        return json_({ detail: 'This plate is still being saved from an earlier attempt. Wait a minute, then submit again.' });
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
        var tag = meta.photos[i];
        return {
          filename: filename,
          scope: tag.scope,
          batch_id: text_(tag.batch_id) || null,
          with_card: tag.with_card,
          mime: 'image/jpeg',
          bytes: bytes.length
        };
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
