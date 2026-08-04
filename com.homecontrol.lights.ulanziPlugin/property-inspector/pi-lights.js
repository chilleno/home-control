/* Shared property-inspector logic for every Home Control action.
 * A page defines window.PI_FIELDS = [{ id, default }] before loading this script;
 * values map 1:1 to form controls whose DOM id matches the settings key. */
(function () {
  var saveTimer = null;
  var devices = [];
  var groups = [];

  /* Tuya setup is global configuration, so every inspector renders it — a Tuya bulb
   * can be the target of a brightness or colour key just as easily as an on/off key.
   * Injected into #tuya-setup-slot instead of duplicated across three HTML files. */
  var TUYA_SETUP_HTML =
    '<details id="tuya-setup">' +
      '<summary data-localize>Tuya setup</summary>' +
      '<div class="muted" id="tuyaWhy" data-localize>' +
        'WiZ bulbs work straight away. Tuya bulbs are encrypted: each one has a secret key that only ' +
        'Tuya will hand out, so this takes three short steps — once.' +
      '</div>' +
      '<div class="step">' +
        '<b data-localize>1. Create a free Tuya developer project</b>' +
        '<div class="muted" data-localize>Sign up, then Cloud → Development → Create Cloud Project. ' +
        'Pick the same data centre your phone app uses. Enable the <i>Device Management</i> and ' +
        '<i>Authorization</i> APIs.</div>' +
        '<button type="button" class="btn" id="openTuya" data-localize>Open iot.tuya.com</button>' +
      '</div>' +
      '<div class="step">' +
        '<b data-localize>2. Link your phone app account</b>' +
        '<div class="muted" data-localize>In the project: Devices → Link App Account → Add App Account, ' +
        'then scan the QR code with the Smart Life / Tuya Smart app (Me → top-right scan icon).</div>' +
      '</div>' +
      '<div class="step">' +
        '<b data-localize>3. Paste the project keys here</b>' +
        '<label for="cloudRegion" data-localize>Data centre</label>' +
        '<select id="cloudRegion"></select>' +
        '<label for="cloudId" data-localize>Access ID / Client ID</label>' +
        '<input type="text" id="cloudId" autocomplete="off" spellcheck="false">' +
        '<label for="cloudSecret" data-localize>Access Secret</label>' +
        '<input type="password" id="cloudSecret" autocomplete="off" spellcheck="false">' +
        '<div class="actions">' +
          '<button type="button" class="btn primary" id="cloudFetch" data-localize>Get my Tuya keys</button>' +
          '<button type="button" class="btn" id="import" data-localize>Import devices.json</button>' +
        '</div>' +
        '<div class="muted" id="cloudStatus" data-localize>Not connected yet.</div>' +
      '</div>' +
      '<div class="muted" data-localize>Keys are stored only on this Mac. Re-run step 3 if you ever ' +
      'remove and re-pair a bulb — Tuya issues a new key each time.</div>' +
    '</details>';

  var slot = document.getElementById('tuya-setup-slot');
  if (slot) slot.innerHTML = TUYA_SETUP_HTML;
  var defaultWhy = (document.getElementById('tuyaWhy') || {}).textContent || '';

  function el(id) {
    return document.getElementById(id);
  }

  function readValue(node) {
    return node.type === 'checkbox' ? node.checked : node.value;
  }

  function writeValue(node, value) {
    if (node.type === 'checkbox') node.checked = value === true || value === 'true';
    else node.value = value == null ? '' : value;
  }

  function collect() {
    var settings = {};
    (window.PI_FIELDS || []).forEach(function (f) {
      var node = el(f.id);
      if (node) settings[f.id] = readValue(node);
    });
    return settings;
  }

  function fill(param) {
    (window.PI_FIELDS || []).forEach(function (f) {
      var node = el(f.id);
      if (!node) return;
      var value = param && param[f.id] != null ? param[f.id] : f.default;
      writeValue(node, value);
    });
    applyVisibility();
    updateTuyaSection();
    renderScenes();
  }

  function save() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(function () {
      $UD.setSettings(collect());
      applyVisibility();
    }, 300);
  }

  /* Rows tagged data-when="field=value[,value]" only show for those values. */
  function applyVisibility() {
    var rows = document.querySelectorAll('[data-when]');
    for (var i = 0; i < rows.length; i++) {
      var rule = rows[i].getAttribute('data-when').split('=');
      var node = el(rule[0]);
      var allowed = (rule[1] || '').split(',');
      var current = node ? String(readValue(node)) : '';
      rows[i].style.display = allowed.indexOf(current) >= 0 ? '' : 'none';
    }
  }

  function renderTargets() {
    var select = el('target');
    if (!select) return;
    var current = select.value;
    var html = '<option value="">— pick a light —</option>';

    if (devices.length) {
      html += '<optgroup label="Lights">';
      devices.forEach(function (d) {
        var warn = !d.hasKey ? '  ⚠ no local key' : d.onLan === false ? '  ⚠ not on network' : '';
        html += '<option value="' + d.id + '">' + escapeHtml(d.name) + ' (' + d.kind + ')' + warn + '</option>';
      });
      html += '</optgroup>';
    }

    html += '<optgroup label="Groups"><option value="all">All lights</option>';
    groups.forEach(function (g) {
      html += '<option value="' + g.id + '">' + escapeHtml(g.name) + '</option>';
    });
    html += '</optgroup>';

    select.innerHTML = html;
    if (current) select.value = current;
    if (!select.value && window.PENDING_TARGET) select.value = window.PENDING_TARGET;
  }

  /* --- group editor (only present on the Light inspector) --- */

  function renderGroupEditor() {
    var pick = el('groupPick');
    if (!pick) return;
    var current = pick.value;
    var html = '<option value="">— new group —</option>';
    groups.forEach(function (g) {
      html += '<option value="' + g.id + '">' + escapeHtml(g.name) + '</option>';
    });
    pick.innerHTML = html;
    if (current) pick.value = current;
    renderGroupMembers();
  }

  function renderGroupMembers() {
    var box = el('groupMembers');
    if (!box) return;
    var selected = groupById(el('groupPick') ? el('groupPick').value : '');
    var members = selected ? selected.deviceIds : [];
    var name = el('groupName');
    if (name) name.value = selected ? selected.name : '';

    box.innerHTML = devices
      .map(function (d) {
        var checked = members.indexOf(d.id) >= 0 ? ' checked' : '';
        return (
          '<label style="font-weight:400"><input type="checkbox" class="group-member" value="' +
          d.id + '"' + checked + '> ' + escapeHtml(d.name) + '</label>'
        );
      })
      .join('');
    if (!devices.length) box.innerHTML = '<div class="muted">No lights yet — press Scan network.</div>';
  }

  function groupById(id) {
    for (var i = 0; i < groups.length; i++) if (groups[i].id === id) return groups[i];
    return null;
  }

  function checkedMembers() {
    var boxes = document.querySelectorAll('.group-member');
    var ids = [];
    for (var i = 0; i < boxes.length; i++) if (boxes[i].checked) ids.push(boxes[i].value);
    return ids;
  }

  function escapeHtml(s) {
    return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function setStatus(text) {
    var node = el('status');
    if (node) node.textContent = text;
  }

  $UD.connect();

  $UD.onConnected(function () {
    var wrapper = document.querySelector('.udpi-wrapper');
    if (wrapper) wrapper.classList.remove('hidden');
    $UD.sendToPlugin({ cmd: 'getDevices' });
    if (el('cloudRegion')) $UD.sendToPlugin({ cmd: 'getCloudConfig' });
    updateTuyaSection();
  });

  $UD.onAdd(function (msg) {
    window.PENDING_TARGET = (msg.param || {}).target;
    window.PENDING_SCENE = (msg.param || {}).sceneId;
    fill(msg.param || {});
    $UD.sendToPlugin({ cmd: 'getDevices' });
  });

  $UD.onParamFromApp(function (msg) {
    window.PENDING_TARGET = (msg.param || {}).target;
    window.PENDING_SCENE = (msg.param || {}).sceneId;
    fill(msg.param || {});
  });

  /* --- Tuya cloud wizard (Light inspector only) --- */

  function renderRegions(regions, selected) {
    var pick = el('cloudRegion');
    if (!pick || !regions) return;
    pick.innerHTML = regions
      .map(function (r) {
        return '<option value="' + r.id + '">' + escapeHtml(r.label) + '</option>';
      })
      .join('');
    if (selected) pick.value = selected;
  }

  /** Devices behind the currently selected target (single, group, or all). */
  function selectedDevices() {
    var target = el('target') ? el('target').value : '';
    if (!target) return [];
    if (target === 'all') return devices;
    if (target.indexOf('group:') === 0) {
      var group = groupById(target);
      if (!group) return [];
      return devices.filter(function (d) { return group.deviceIds.indexOf(d.id) >= 0; });
    }
    return devices.filter(function (d) { return d.id === target; });
  }

  /* Open the setup panel by itself when the chosen light is a Tuya bulb that still
   * has no local key — that key is the only thing standing between press and light. */
  function updateTuyaSection() {
    var box = el('tuya-setup');
    var why = el('tuyaWhy');
    if (!box || !why) return;

    var tuya = selectedDevices().filter(function (d) { return d.kind === 'tuya'; });
    var keyless = tuya.filter(function (d) { return !d.hasKey; });

    var offline = tuya.filter(function (d) { return d.hasKey && d.onLan === false; });
    if (!keyless.length && offline.length) {
      // key is fine, the bulb has simply never answered on this network
      why.className = 'muted err';
      why.textContent =
        offline.map(function (d) { return d.name; }).join(', ') +
        ' has a key but has never been seen on your network. Power the bulb on and press Scan network.';
      return;
    }
    if (keyless.length) {
      box.open = true;
      why.className = 'muted err';
      why.textContent =
        keyless.map(function (d) { return d.name; }).join(', ') +
        ' needs a Tuya local key before this key can control it. Three steps, once:';
    } else if (tuya.length) {
      why.className = 'muted ok';
      why.textContent = 'Tuya keys are in place for this light. Re-run step 3 if you re-pair it in the app.';
    } else {
      why.className = 'muted';
      why.textContent = defaultWhy;
    }
  }

  /* --- scene list, which differs per brand -------------------------------- */

  var WIZ_SCENES = [
    'Ocean', 'Romance', 'Sunset', 'Party', 'Fireplace', 'Cozy', 'Forest', 'Pastel colors',
    'Wake-up', 'Bedtime', 'Warm white', 'Daylight', 'Cool white', 'Night light', 'Focus',
    'Relax', 'True colors', 'TV time', 'Plant growth', 'Spring', 'Summer', 'Fall',
    'Deep dive', 'Jungle', 'Mojito', 'Club', 'Christmas', 'Halloween', 'Candlelight',
    'Golden white', 'Pulse', 'Steampunk',
  ];
  // Tuya bulbs expose eight scenes on scene_data_v2; ids beyond that do not exist.
  var TUYA_SCENES = ['Night', 'Read', 'Work', 'Leisure', 'Soft', 'Colourful', 'Dazzling', 'Gorgeous'];

  function renderScenes() {
    var select = el('sceneId');
    if (!select) return;

    var sel = selectedDevices();
    var tuyaCount = sel.filter(function (d) { return d.kind === 'tuya'; }).length;
    var tuyaOnly = sel.length > 0 && tuyaCount === sel.length;
    var names = tuyaOnly ? TUYA_SCENES : WIZ_SCENES;

    var current = select.value || window.PENDING_SCENE || '1';
    select.innerHTML = names
      .map(function (name, i) {
        return '<option value="' + (i + 1) + '">' + escapeHtml(name) + '</option>';
      })
      .join('');
    select.value = Math.min(Number(current) || 1, names.length);

    var note = el('sceneNote');
    if (note) {
      if (tuyaOnly) note.textContent = 'Tuya scene list (8 built-in scenes).';
      else if (tuyaCount) note.textContent = 'WiZ scene list. Tuya bulbs in this group use their own scene ' + select.value + '.';
      else note.textContent = 'WiZ scene list (ids 1–32).';
    }
  }

  function setCloudStatus(text, kind) {
    var node = el('cloudStatus');
    if (!node) return;
    node.textContent = text;
    node.className = 'muted' + (kind ? ' ' + kind : '');
  }

  $UD.onSendToPropertyInspector(function (msg) {
    var data = msg.payload || msg.param || msg || {};

    if (data.cmd === 'cloudConfig') {
      renderRegions(data.regions, data.region);
      if (el('cloudId')) el('cloudId').value = data.clientId || '';
      if (data.hasSecret) {
        if (el('cloudSecret')) el('cloudSecret').placeholder = '•••••••• (saved)';
        setCloudStatus('Credentials saved. Press "Get my Tuya keys" to refresh them.');
      }
      return;
    }

    if (data.cmd === 'cloudResult') {
      if (data.ok === null) {
        setCloudStatus(data.message || 'Working…');
      } else if (data.ok) {
        var text = data.message || 'Done.';
        if (data.keyless && data.keyless.length) text += ' Without a key: ' + data.keyless.join(', ') + '.';
        setCloudStatus(text, 'ok');
        if (el('cloudSecret')) el('cloudSecret').value = '';
      } else {
        setCloudStatus((data.error || 'Failed.') + (data.hint ? ' — ' + data.hint : ''), 'err');
      }
      return;
    }

    if (data.cmd !== 'devices') return;
    devices = data.devices || [];
    groups = data.groups || [];
    renderTargets();
    renderGroupEditor();
    updateTuyaSection();
    renderScenes();

    var missing = devices.filter(function (d) { return !d.hasKey; }).length;
    if (data.scanned) {
      setStatus(devices.length ? 'Found ' + devices.length + ' light(s).' : 'No lights found — check the bulbs are powered and on this network.');
    } else if (!devices.length) {
      setStatus('No lights configured yet — press Scan network.');
    } else {
      setStatus(devices.length + ' light(s) configured' + (missing ? ', ' + missing + ' still need a Tuya local key' : '') + '.');
    }
    if (data.imported != null) setStatus('Imported ' + data.imported + ' Tuya key(s).');
  });

  document.addEventListener('input', save);
  document.addEventListener('change', function (event) {
    if (event.target && event.target.id === 'groupPick') renderGroupMembers();
    if (event.target && event.target.id === 'target') {
      updateTuyaSection();
      renderScenes();
    }
    save();
  });

  document.addEventListener('click', function (event) {
    var id = event.target && event.target.id;
    if (id === 'scan') {
      setStatus('Scanning… this takes about 15 seconds.');
      $UD.sendToPlugin({ cmd: 'scan' });
    } else if (id === 'import') {
      $UD.sendToPlugin({ cmd: 'importKeys' });
    } else if (id === 'identify') {
      var target = el('target');
      if (target && target.value) $UD.sendToPlugin({ cmd: 'identify', id: target.value });
    } else if (id === 'groupSave') {
      var name = el('groupName');
      if (!name || !name.value.trim()) {
        setStatus('Give the group a name first.');
        return;
      }
      $UD.sendToPlugin({
        cmd: 'saveGroup',
        id: el('groupPick').value || undefined,
        name: name.value.trim(),
        deviceIds: checkedMembers(),
      });
      setStatus('Group saved.');
    } else if (id === 'openTuya') {
      $UD.sendToPlugin({ cmd: 'openUrl', url: 'https://iot.tuya.com/' });
    } else if (id === 'cloudFetch') {
      setCloudStatus('Contacting Tuya…');
      $UD.sendToPlugin({
        cmd: 'fetchCloudKeys',
        region: el('cloudRegion') ? el('cloudRegion').value : 'eu',
        clientId: el('cloudId') ? el('cloudId').value.trim() : '',
        clientSecret: el('cloudSecret') ? el('cloudSecret').value.trim() : '',
      });
    } else if (id === 'groupDelete') {
      var pick = el('groupPick');
      if (pick && pick.value) {
        $UD.sendToPlugin({ cmd: 'removeGroup', id: pick.value });
        setStatus('Group deleted.');
      }
    }
  });
})();
