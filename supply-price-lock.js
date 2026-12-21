/*
 * HireHop plugin: Supply list price lock
 * Patch Productions
 *
 * Lets a heading (and, optionally, the whole job) hold a confirmed price while
 * kit is added, swapped, deleted or edited on the Supplying tab.
 *
 * How it works
 *  - Lock state lives in custom fields (create these in HireHop settings):
 *      Heading fields: price_lock (Yes or no), price_lock_amount (Money)
 *      Job fields:     job_price_lock (Yes or no), job_price_lock_amount (Money)
 *  - Make as many changes as you like. A bar above the supply list shows which
 *    locked headings are off their price; press Apply price locks and every priced
 *    line in each of those headings is scaled by the same factor (list prices untouched, so it shows up as a discount) until the
 *    total matches. Kit contents are adjusted too (via HireHop's own Autopull save).
 *  - Labour, logistics and other services are never discounted: only hire and sales
 *    lines are re-priced, the rest count towards the heading total unchanged.
 *  - Ticking "Price Locked?" on a heading records the heading's current total as
 *    the locked price (overwriting any old figure) unless you typed a different one.
 *  - The job lock (tick Job Price Locked? in the job's Edit box) simply locks every
 *    priced heading at its current total; untick it to unlock every heading.
 *  - "Re-lock at current prices" accepts the new totals as the locked prices. It only
 *    touches headings that are off their price (plus new headings while the job lock
 *    is on), then updates the job's locked total in one save.
 *  - The Job tab shows the lock status with Lock / Unlock / Re-lock / Apply buttons.
 *  - Headings that contain sub-headings show "All inside £x" (ex VAT) at the right of the row.
 *  - Search box above the list highlights lines by name, part number, description or
 *    barcode, kit contents included (Enter = next match).
 *  - Labour-only headings, and headings that total 0, are locked too (labour is never
 *    discounted); if a labour-only one goes off its price, Re-lock at current prices
 *    accepts the new total.
 *  - "Lock to new version" creates the next quote version: it locks every heading and the
 *    job at the current prices, tags the lock with the version (archive count + 1,
 *    e.g. "V14") and saves the "Quote sent - V14 - date" archive. The quote templates
 *    print the job's version field (or "Draft") and no longer archive on print.
 *    Optional Text fields (30 characters): price_lock_version (heading), job_price_lock_version (job).
 *  - "Save quote to Files" (once the job has a version): choose the quote's ticks in a pop-up
 *    (starting from the ones last used), then HireHop makes the quote PDF and it is saved to
 *    the job's Files as "Quote V14 - dd-mm-yyyy.pdf", with what you typed as "what's changed"
 *    as its description and the "Show in portal" file field ticked (the full list of ticks goes
 *    in the optional files Text field quote_ticks). The ticks are kept in the job field quote_options
 *    (Text) so HireHop's PDF maker can use them.
 *    Re-locking without sending clears the version on what it re-locks.
 *
 * Header items
 *  1. Heading price lock (per heading, native heading edit box)
 *  2. Job price lock (reads job_price_lock / job_price_lock_amount)
 *  3. Status bar above the supply list, plus a lock badge on each locked heading row
 */
(function () {
  'use strict';

  if (window.__supplyPriceLockLoaded) return;
  window.__supplyPriceLockLoaded = true;

  var $ = window.jQuery;
  if (!$) return;

  var F = {
    LOCK: 'price_lock',
    AMT: 'price_lock_amount',
    JLOCK: 'job_price_lock',
    JAMT: 'job_price_lock_amount',
    TIME: 'price_lock_time',        // optional: Date and time, on headings
    JTIME: 'job_price_lock_time',   // optional: Date and time, on the job
    VER: 'price_lock_version',      // optional: Text, on headings ("V14")
    JVER: 'job_price_lock_version', // optional: Text, on the job ("V14")
    QOPTS: 'quote_options',         // Text on the job: the quote's ticks, for HireHop's PDF maker
    PORTAL: 'show_in_portal',       // optional: Yes or no, on files
    TICKS: 'quote_ticks'            // optional: Text on files, the full list of ticks
  };

  // The quote document ("1. Patch Quote - Options") that Save quote to Files turns into a PDF.
  var QUOTE_DOC_ID = 132;

  // The quote's tick boxes (same names as its options bar), each with a one-letter code
  // so they fit in the job's quote_options field ("v1:stw").
  var QOPTS = [
    ['summary', 's', 'Summary page', 'Summary'], ['discount', 'd', 'Discount', 'Discount'], ['discpct', 'p', 'Discount %', 'Disc %'],
    ['prices', 'i', 'Item prices', 'Prices'], ['accessories', 'a', 'Accessories', 'Accessories'], ['subtotals', 't', 'Sub-group totals', 'Subtotals'],
    ['stats', 'w', 'Value & weight', 'Value/weight'], ['payterms', 'y', 'Payment terms', 'Pay terms'], ['hdates', 'h', 'Heading dates', 'Head dates'],
    ['ldates', 'l', 'Labour dates', 'Lab dates'], ['ldays', 'n', 'Labour days', 'Lab days'], ['hperiod', 'c', 'Charge period', 'Charge period'],
    ['bd_hire_split', 'B', 'Breakdown: Hire equipment + Licences', 'BD hire+lic'], ['bd_hire_all', 'A', 'Breakdown: Hire equipment (incl. licences)', 'BD hire all'],
    ['bd_labour', 'L', 'Breakdown: Labour', 'BD labour'], ['bd_labour_all', 'K', 'Breakdown: Labour (incl. accommodation & expenses)', 'BD labour all'],
    ['bd_logistics', 'G', 'Breakdown: Logistics', 'BD logistics'], ['bd_accommodation', 'M', 'Breakdown: Accommodation & expenses', 'BD accom']
  ];
  var QDEFAULT = { subtotals: true, stats: true };   // the template's own defaults
  var QCLASH = { bd_hire_split: ['bd_hire_all'], bd_hire_all: ['bd_hire_split'], bd_labour: ['bd_labour_all'],
    bd_labour_all: ['bd_labour', 'bd_accommodation'], bd_accommodation: ['bd_labour_all'] };

  var SCAN_INTERVAL_MS = 1500;
  var CHECK_DELAY_MS = 1500;
  // HireHop allows about 60 requests a minute per user; each price change is
  // roughly two requests (save + total), so pace the steps to stay under that.
  var STEP_DELAY_MS = 2500;
  var TOLERANCE = 0.005;
  var MAX_PASSES = 6;
  var COOLDOWN_MS = 150000; // after a HireHop "too many transactions" warning

  // ---------------------------------------------------------------- helpers

  function num(v) {
    var n = parseFloat(String(v).replace(/,/g, ''));
    return isNaN(n) ? 0 : n;
  }

  function intval0(v) {
    var n = parseInt(v, 10);
    return isNaN(n) ? 0 : n;
  }

  function round2(v) {
    return Math.round(v * 100) / 100;
  }

  function isTrue(v) {
    return v === true || v === 1 || v === '1' || v === 'true';
  }

  function sleep(ms) {
    return new Promise(function (r) { setTimeout(r, ms); });
  }

  function waitFor(cond, timeout, interval) {
    timeout = timeout || 12000;
    interval = interval || 150;
    return new Promise(function (resolve) {
      var start = Date.now();
      (function tick() {
        var ok = false;
        try { ok = cond(); } catch (e) { ok = false; }
        if (ok) return resolve(true);
        if (Date.now() - start > timeout) return resolve(false);
        setTimeout(tick, interval);
      })();
    });
  }

  function money(v) {
    return '\u00A3' + round2(v).toLocaleString('en-GB', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }

  function cfValue(data, name) {
    var cf = data && data.CUSTOM_FIELDS;
    if (!cf || typeof cf !== 'object' || !cf[name]) return null;
    return cf[name].value;
  }

  // Optional "last locked at" fields: only written if they exist in HireHop.
  function fieldDefinition(group, name) {
    var defs = window.user && window.user.FIELD_DEFINITIONS && window.user.FIELD_DEFINITIONS[group];
    if (!defs) return null;
    for (var i = 0; i < defs.length; i++) if (defs[i].NAME === name) return defs[i];
    return null;
  }

  function stamp(group, name) {
    var def = fieldDefinition(group, name);
    if (!def || !window.moment) return null;
    var data = { type: 'datetime', value: window.moment().format('YYYY-MM-DD HH:mm:ss') };
    if (def.FORMAT) data.format = def.FORMAT;
    return data;
  }

  function niceTime(value) {
    if (!value || !window.moment) return '';
    var m = window.moment(value);
    return m.isValid() ? m.format('D MMM YYYY, HH:mm') : '';
  }

  function hasField(group, name) { return !!fieldDefinition(group, name); }

  function verData(value) { return { type: 'string', value: value || '' }; }

  // The quote / confirmation prints "Version" = number of archives on the job + 1.
  async function nextVersion() {
    var id = window.job_data && window.job_data.ID;
    if (!id) throw new Error('could not tell which job this is');
    var r = await fetch('/php_functions/archive_list.php?pq_datatype=JSON&page=0&rows=1&job=' + encodeURIComponent(id),
      { credentials: 'same-origin' }).then(function (x) { return x.json(); });
    var n = parseInt(r && (r.totalRecords !== undefined ? r.totalRecords : r.total), 10);
    if (isNaN(n)) throw new Error('could not read the job\u2019s archive count');
    return 'V' + (n + 1);
  }

  // -------------------------------------------------------------- tree reads

  function nodeData(tree, id) {
    var n = tree.get_node(id);
    return n && n.data ? n.data : null;
  }

  function nearestHeading(tree, node) {
    var p = node.parent;
    while (p && p !== '#') {
      var pn = tree.get_node(p);
      if (pn && pn.data && pn.data.kind === 0) return pn;
      p = pn ? pn.parent : null;
    }
    return null;
  }

  function nearestStockOwner(tree, node) {
    var p = node.parent;
    while (p && p !== '#') {
      var pn = tree.get_node(p);
      if (pn && pn.type === 'stock') return pn;
      p = pn ? pn.parent : null;
    }
    return null;
  }

  // Priced lines that count towards a heading's own total (sub-headings are
  // excluded, matching what HireHop shows on the heading row).
  function headingAtoms(inst, tree, headNode) {
    var atoms = [];
    (function walk(node) {
      (node.children || []).forEach(function (cid) {
        var c = tree.get_node(cid);
        if (!c || !c.data) return;
        var k = c.data.kind;
        if (k === 0) return;                 // sub-heading: its own lock/total
        if (k !== 5 && k !== 6) atoms.push(c);
        walk(c);
      });
    })(headNode);
    return atoms;
  }

  // A heading's own lines plus everything inside its sub-headings (ex VAT).
  function rollupTotal(inst, tree, head) {
    var total = sumAtoms(inst, headingAtoms(inst, tree, head));
    var subs = 0;
    (function walk(node) {
      (node.children || []).forEach(function (cid) {
        var c = tree.get_node(cid);
        if (!c || !c.data) return;
        if (c.data.kind === 0) { subs++; total += sumAtoms(inst, headingAtoms(inst, tree, c)); }
        walk(c);
      });
    })(head);
    return { total: round2(total), subs: subs };
  }

  // Every priced line in the job, with the heading it belongs to (or null).
  function allAtoms(inst, tree) {
    var atoms = [];
    (function walk(node) {
      (node.children || []).forEach(function (cid) {
        var c = tree.get_node(cid);
        if (!c || !c.data) return;
        var k = c.data.kind;
        if (k !== 0 && k !== 5 && k !== 6) atoms.push(c);
        walk(c);
      });
    })(tree.get_node('#'));
    return atoms;
  }

  // Only hire and sales lines (HireHop kinds 2 and 3) are ever re-priced.
  // Labour, logistics and other services keep their price but still count
  // towards the heading total. This matches HireHop's own Apply discount.
  function isScalable(node) {
    var k = Number(node.data && node.data.kind);
    return k === 2 || k === 3;
  }

  function atomPrice(inst, node) {
    return inst.get_item_price(node.data) || 0;
  }

  function sumAtoms(inst, atoms) {
    var t = 0;
    atoms.forEach(function (a) { t += atomPrice(inst, a); });
    return round2(t);
  }

  function headingNodes(tree) {
    return tree.get_json('#', { flat: true })
      .map(function (j) { return tree.get_node(j.id); })
      .filter(function (n) { return n && n.data && n.data.kind === 0; });
  }

  function headingLockInfo(node) {
    return {
      locked: isTrue(cfValue(node.data, F.LOCK)),
      amount: num(cfValue(node.data, F.AMT)),
      ver: String(cfValue(node.data, F.VER) || '')
    };
  }

  // The page keeps window.job_data up to date after the job is saved.
  function jobCustomFields(inst) {
    if (window.job_data && window.job_data.CUSTOM_FIELDS) return window.job_data.CUSTOM_FIELDS;
    if (inst.options.job_data && inst.options.job_data.CUSTOM_FIELDS) return inst.options.job_data.CUSTOM_FIELDS;
    return null;
  }

  function jobLockInfo(inst) {
    var cf = jobCustomFields(inst);
    if (!cf) return { locked: false, amount: 0, ver: '' };
    return {
      locked: !!cf[F.JLOCK] && isTrue(cf[F.JLOCK].value),
      amount: cf[F.JAMT] ? num(cf[F.JAMT].value) : 0,
      ver: cf[F.JVER] && cf[F.JVER].value ? String(cf[F.JVER].value) : ''
    };
  }

  // ------------------------------------------------------------ scaling maths

  // Returns new line totals (display currency) so the atoms add up to target.
  function scalePlan(inst, atoms, target) {
    var priced = atoms.filter(function (a) { return atomPrice(inst, a) > 0; });
    var total = sumAtoms(inst, priced);
    if (!priced.length || total <= 0) return { error: 'no hire lines to adjust (labour and logistics are never discounted)' };
    if (target < -TOLERANCE) return { error: 'the locked price is less than the labour and logistics in it' };
    if (target < 0) target = 0;
    var factor = target / total;
    var lines = priced.map(function (a) {
      var old = atomPrice(inst, a);
      return { node: a, old: old, next: round2(old * factor) };
    });
    var sum = 0;
    lines.forEach(function (l) { sum += l.next; });
    var rem = round2(target - sum);
    if (Math.abs(rem) >= TOLERANCE) {
      var biggest = lines.reduce(function (b, l) { return l.old > b.old ? l : b; }, lines[0]);
      biggest.next = round2(biggest.next + rem);
    }
    lines = lines.filter(function (l) { return Math.abs(l.next - l.old) >= TOLERANCE; });
    return { lines: lines, factor: factor };
  }

  // ---------------------------------------------------------- applying prices

  // HireHop shows failures in an "Error" dialog. While we work with dialogs
  // hidden, look for one, read it, close it and turn it into an Error.
  function takeErrorDialog() {
    var found = null;
    $('.ui-dialog').each(function () {
      var $d = $(this);
      if ($d.css('display') === 'none') return;
      var title = $d.find('.ui-dialog-title').first().text();
      if (/error|warning/i.test(title)) {
        found = $.trim($d.find('.ui-dialog-content').first().text());
        $d.find('.ui-dialog-titlebar-close').first().click();
      }
    });
    return found;
  }

  function failWith(what, inst) {
    var err = takeErrorDialog();
    try { if (inst.autopull_dlg.dialog('isOpen')) inst.autopull_dlg.dialog('close'); } catch (e1) { /* ignore */ }
    try { if (inst.item_edit_dlg.dialog('isOpen')) inst.item_edit_dlg.dialog('close'); } catch (e2) { /* ignore */ }
    try {
      var jobBox = $('#edit_dialog').data('customJob_edit');
      if (jobBox && jobBox.element.dialog('isOpen')) jobBox.element.dialog('close');
    } catch (e3) { /* ignore */ }
    if (err && /too many|transactions|rate/i.test(err)) {
      inst.__spl_cooldownUntil = Date.now() + COOLDOWN_MS;
      var e = new Error('HireHop asked us to slow down (\u201C' + err + '\u201D). Press Apply price locks again in a couple of minutes.');
      e.cooldown = true;
      throw e;
    }
    throw new Error(what + (err ? ' (HireHop said: ' + err + ')' : ''));
  }

  async function applyDirect(inst, tree, line) {
    tree.deselect_all(true);
    tree.select_node(line.node.id, true);
    inst.edit_item();
    var open = await waitFor(function () { return inst.item_edit_dlg.dialog('isOpen'); }, 5000);
    if (!open) failWith('could not open the edit box for ' + line.node.data.title, inst);
    inst.price.val(line.next.toFixed(2)).trigger('change');
    await sleep(200);
    inst.save_item();
    var closed = await waitFor(function () { return !inst.item_edit_dlg.dialog('isOpen'); }, 20000);
    if (!closed) failWith('saving ' + line.node.data.title + ' did not finish', inst);
    await sleep(STEP_DELAY_MS);
  }

  async function applyKit(inst, tree, ownerKey, lines) {
    var first = lines[0].node;
    tree.deselect_all(true);
    tree.select_node(first.id, true);
    inst.edit_item();
    var ready = await waitFor(function () {
      if (!inst.autopull_dlg || !inst.autopull_dlg.dialog('isOpen')) return false;
      var g = inst.autopull_grid;
      return g && g.hasClass('pq-grid') && (g.pqGrid('option', 'dataModel.data') || []).length > 0;
    }, 20000);
    if (!ready) failWith('could not open the kit box for ' + first.data.title, inst);
    await sleep(400);
    var rows = inst.autopull_grid.pqGrid('option', 'dataModel.data');
    var wanted = {};
    lines.forEach(function (l) { wanted[String(l.node.data.ID)] = l.next; });
    var hit = 0;
    rows.forEach(function (rd) {
      if (rd._rowType !== 'item') return;
      // Never let a price change add kit items that are not on the job.
      if (rd.PROMPT != 2 && intval0(rd.CHECKED) === 1 && !(rd.ITEM_ID && tree.get_node('c' + rd.ITEM_ID))) rd.CHECKED = 0;
      var key = String(rd.ITEM_ID);
      if (wanted[key] === undefined) return;
      var next = wanted[key];
      rd._price_disp = next.toFixed(2);
      var unit = parseFloat(rd._unit_price_disp);
      var disc = window.calculate_discount(parseFloat(rd.QTY), unit, next);
      rd._discount_disp = disc;
      hit++;
    });
    if (hit !== lines.length) {
      inst.autopull_dlg.dialog('close');
      throw new Error('kit "' + (ownerKey || '') + '" did not list every line I needed (' + hit + ' of ' + lines.length + ')');
    }
    inst.autopull_save();
    var closed = await waitFor(function () { return !inst.autopull_dlg.dialog('isOpen'); }, 25000);
    if (!closed) failWith('saving the kit did not finish', inst);
    await sleep(STEP_DELAY_MS);
  }

  async function applyPlan(inst, tree, lines, say) {
    var direct = [];
    var kits = {};
    lines.forEach(function (l) {
      if (String(l.node.type).indexOf('pull_') === 0) {
        var owner = nearestStockOwner(tree, l.node);
        var key = owner ? owner.id : 'none';
        (kits[key] = kits[key] || []).push(l);
      } else {
        direct.push(l);
      }
    });
    var kitKeys = Object.keys(kits);
    var steps = direct.length + kitKeys.length, done = 0;
    for (var i = 0; i < direct.length; i++) {
      say('Adjusting prices (' + (++done) + ' of ' + steps + ')\u2026');
      await applyDirect(inst, tree, direct[i]);
    }
    for (var k = 0; k < kitKeys.length; k++) {
      say('Adjusting prices (' + (++done) + ' of ' + steps + ')\u2026');
      var owner = tree.get_node(kitKeys[k]);
      await applyKit(inst, tree, owner && owner.data ? owner.data.title : kitKeys[k], kits[kitKeys[k]]);
    }
  }

  // ------------------------------------------------------------- the checker

  // Next locked heading that is off its price and can be balanced. Headings with
  // no hire or sales lines (labour only) cannot be balanced: they are listed in
  // the stuck list (when given) and the user can re-lock them at their new total.
  function findWork(inst, tree, stuck) {
    var heads = headingNodes(tree);
    var work = null;

    for (var i = 0; i < heads.length; i++) {
      var info = headingLockInfo(heads[i]);
      if (!info.locked) continue;
      var atoms = headingAtoms(inst, tree, heads[i]);
      var total = sumAtoms(inst, atoms);
      if (Math.abs(total - info.amount) < TOLERANCE) continue;
      var scal = atoms.filter(isScalable);
      if (sumAtoms(inst, scal) <= 0) {
        if (stuck) stuck.push(heads[i].data.title);
        continue;
      }
      if (!work) {
        var fixed = round2(total - sumAtoms(inst, scal));
        work = { label: heads[i].data.title, atoms: scal, target: round2(info.amount - fixed), total: total, goal: info.amount };
      }
    }
    return work;
  }

  // While adjusting, HireHop's own edit boxes are used behind the scenes;
  // keep them invisible so nothing flashes on screen.
  function setWorking(on) {
    if (!document.getElementById('spl_style')) {
      var st = document.createElement('style');
      st.id = 'spl_style';
      st.textContent = 'body.spl_working .ui-dialog, body.spl_working .ui-widget-overlay { visibility: hidden !important; }';
      document.head.appendChild(st);
    }
    document.body.classList.toggle('spl_working', !!on);
  }

  function createBar(inst) {
    var bar = $('<div class="spl_bar">').css({
      margin: '4px 0', padding: '4px 8px', borderRadius: '4px', fontSize: '12px',
      display: 'none', border: '1px solid #c9c9c9', background: '#f4f4f4'
    });
    var host = inst.element;
    host.prepend(bar);
    return bar;
  }

  var COLOURS = { info: ['#eef5ff', '#7aa7e0'], ok: ['#effaf0', '#7bc47f'], warn: ['#fff3e0', '#e0a050'], error: ['#fdecea', '#e07070'] };

  var BUTTONS = {
    apply: ['Apply price locks', 'Pull the prices back to the locked prices', function (inst) { runCheck(inst); }],
    relock: ['Re-lock at current prices', 'Accept the current prices as the new locked prices', function (inst) { relock(inst); }],
    lock: ['Lock job at current prices', 'Lock the job (and every heading) at the prices as they are now', function (inst) { relock(inst, { jobOn: true }); }],
    unlock: ['Unlock job', 'Unlock the job and every heading', function (inst) { unlockJob(inst); }],
    savepdf: ['Save quote to Files', 'Make the quote PDF for this version, with the ticks you choose, and save it to the job\u2019s Files', function (inst) { openSaveDialog(inst); },
      function (inst) { return jobLockInfo(inst || { options: {} }).ver ? '' : 'Lock to new version first: the quote is still a Draft'; }],
    sendq: ['Lock to new version', 'Creates the next quote version: locks the job and every heading at the current prices, tags them with the version (e.g. V14) and saves the \u201cQuote sent - V14\u201d archive. Then print or email the quote.', function (inst) { sendLock(inst); }]
  };

  function addButton(host, inst, name) {
    var b = BUTTONS[name];
    var off = b[3] ? b[3](inst) : '';
    $('<button type="button" class="spl_btn">').text(b[0]).attr('title', off || b[1])
      .prop('disabled', !!off)
      .css({ marginLeft: '10px', padding: '1px 8px', cursor: off ? 'default' : 'pointer', opacity: off ? 0.5 : 1 })
      .on('click', function () { if (!off) withInst(inst, b[2]); })
      .appendTo(host);
  }

  function findInst() {
    var found = null;
    $('.custom_itemsFrame').each(function () {
      var i = $(this).data('customItems');
      if (i && i.__spl_patched && !found) found = i;
    });
    return found;
  }

  // HireHop only builds the supply list the first time the Supplying tab is
  // opened. From the Job tab, open it quietly, wait for the list, and go back.
  async function loadItems() {
    var tab = document.getElementById('supplying_tab');
    var back = $('a[href="#details_tab"]')[0];
    if (!tab) return null;
    tab.click();
    await waitFor(function () {
      var i = findInst();
      var t = i && i.items_to_supply_tree && i.items_to_supply_tree.jstree(true);
      return t && t.get_json('#', { flat: true }).length > 0;
    }, 25000);
    await sleep(800);
    if (back) back.click();
    return findInst();
  }

  async function withInst(inst, fn) {
    inst = inst || findInst() || await loadItems();
    if (inst) fn(inst);
  }

  // buttons: true (just Apply, used for errors) or a list such as ['apply', 'relock'].
  function showBar(inst, text, kind, buttons) {
    inst.__spl_view = { text: text || '', kind: kind || 'info' };
    var bar = inst.__spl_bar;
    if (!bar || !bar.length || !$.contains(document, bar[0])) bar = inst.__spl_bar = createBar(inst);
    var c = COLOURS[kind || 'info'];
    // The search box shares this row (right hand side); keep it across redraws.
    var $s = inst.__spl_search;
    var hasSearch = !!($s && $s.length);
    if (hasSearch) $s.detach();
    bar.empty();
    var hasText = !!text;
    if (hasText) bar.css({ background: c[0], borderColor: c[1], padding: '4px 8px' });
    else bar.css({ background: 'transparent', borderColor: 'transparent', padding: '0 8px' });
    bar.css({ display: (hasText || hasSearch) ? 'flex' : 'none', flexWrap: 'wrap', alignItems: 'center' });
    if (hasText) {
      $('<span class="spl_bar_text">').css({ flex: '1 1 260px', marginRight: '6px' })
        .attr('title', kind === 'ok' && inst.__spl_tip ? inst.__spl_tip : '').text(text).appendTo(bar);
    }
    if (buttons === true) buttons = ['apply'];
    (buttons || []).forEach(function (name) { addButton(bar, inst, name); });
    if (hasSearch) $s.appendTo(bar);
  }

  function idleSummary(inst, tree) {
    var parts = [];
    var tip = [];
    var heads = headingNodes(tree);
    var n = 0;
    heads.forEach(function (h) {
      var i = headingLockInfo(h);
      if (i.locked) { n++; tip.push(h.data.title + ' ' + money(i.amount) + (i.ver ? ' (' + i.ver + ')' : '')); }
    });
    if (n) parts.push(n === heads.length ? n + ' heading' + (n === 1 ? '' : 's') : n + ' of ' + heads.length + ' headings');
    var job = jobLockInfo(inst);
    if (job.locked) {
      var jcf = jobCustomFields(inst);
      var jt = jcf && jcf[F.JTIME] ? niceTime(jcf[F.JTIME].value) : '';
      var jv = job.ver ? job.ver + (jt ? ', ' : '') : '';
      parts.push('Job ' + money(job.amount) + (jv || jt ? ' (' + (job.ver ? jv : '') + (jt ? 'locked ' + jt : '') + ')' : ''));
    }
    inst.__spl_tip = tip.join('\n');
    if (!parts.length) return '';
    return '\uD83D\uDD12 Price locked: ' + parts.join(' \u00B7 ');
  }

  // The job lock is simply "lock every heading" / "unlock every heading".
  async function syncJobLock(inst, tree, say) {
    var job = jobLockInfo(inst);
    if (inst.__spl_jobSeen === undefined) { inst.__spl_jobSeen = job.locked; return; }
    if (inst.__spl_jobSeen === job.locked) return;
    inst.__spl_jobSeen = job.locked;
    var heads = headingNodes(tree).filter(function (h) {
      var info = headingLockInfo(h);
      if (info.locked === job.locked) return false;
      // Every heading is locked, even one that totals 0 (empty, labour only, or
      // free items); labour is simply never discounted to balance a heading.
      return true;
    });
    for (var i = 0; i < heads.length; i++) {
      say((job.locked ? 'Locking' : 'Unlocking') + ' headings (' + (i + 1) + ' of ' + heads.length + ')\u2026');
      await setHeadingLock(inst, tree, heads[i], job.locked);
    }
  }

  async function setHeadingLock(inst, tree, head, on) {
    tree.deselect_all(true);
    tree.select_node(head.id, true);
    inst.edit_item();
    var open = await waitFor(function () { return inst.item_edit_dlg.dialog('isOpen'); }, 5000);
    if (!open) failWith('could not open the heading box for ' + head.data.title, inst);
    // The heading box has one tick box (Price Locked?); the amount is filled
    // in by save_item_params when a lock is switched on.
    inst.custom_fields_heading_container.find('input[type=checkbox]').first().prop('checked', !!on).trigger('change');
    await sleep(200);
    inst.save_item();
    var closed = await waitFor(function () { return !inst.item_edit_dlg.dialog('isOpen'); }, 20000);
    if (!closed) failWith('saving the heading ' + head.data.title + ' did not finish', inst);
    await sleep(STEP_DELAY_MS);
  }

  async function runCheck(inst) {
    if (inst.__spl_busy) return;
    var tree = inst.items_to_supply_tree.jstree(true);
    if (!tree) return;
    if (inst.__spl_cooldownUntil && Date.now() < inst.__spl_cooldownUntil) {
      var mins = Math.ceil((inst.__spl_cooldownUntil - Date.now()) / 60000);
      showBar(inst, '\uD83D\uDD12 HireHop asked us to slow down. Try again in about ' + mins + ' minute' + (mins === 1 ? '' : 's') + '.', 'warn', true);
      return;
    }
    inst.__spl_busy = true;
    var hid = false;
    var say = function (t) { showBar(inst, '\uD83D\uDD12 ' + t, 'info'); };
    try {
      if (inst.__spl_jobSeen === undefined || inst.__spl_jobSeen !== jobLockInfo(inst).locked) {
        if (inst.__spl_jobSeen !== undefined) { setWorking(true); hid = true; }
        await syncJobLock(inst, tree, say);
        await sleep(600);
      }
      var stuck = [];
      for (var pass = 0; pass < MAX_PASSES; pass++) {
        stuck = [];
        var work = findWork(inst, tree, stuck);
        if (!work) break;
        var plan = scalePlan(inst, work.atoms, work.target);
        if (plan.error) {
          showBar(inst, '\uD83D\uDD12 Can\u2019t hold the price for ' + work.label + ': ' + plan.error + '.', 'warn');
          return;
        }
        if (!plan.lines.length) break;
        say('Holding ' + work.label + ' at ' + money(work.goal) + ' (was ' + money(work.total) + ')\u2026');
        setWorking(true); hid = true;
        await applyPlan(inst, tree, plan.lines, function (t) { say(work.label + ': ' + t); });
        await sleep(600);
        if (pass === MAX_PASSES - 1) {
          showBar(inst, '\uD83D\uDD12 ' + work.label + ' is still not at the locked price after ' + MAX_PASSES + ' tries.', 'warn');
          return;
        }
      }
      if (stuck.length) {
        showBar(inst, '\uD83D\uDD12 Can\u2019t balance ' + stuck.join(', ') + ': no hire lines to adjust (labour is never discounted). Press Re-lock at current prices to accept ' +
          (stuck.length === 1 ? 'its new total' : 'their new totals') + '.', 'warn', ['relock']);
      } else {
        var s = idleSummary(inst, tree);
        showBar(inst, s, s ? 'ok' : 'info');
      }
    } catch (e) {
      showBar(inst, '\uD83D\uDD12 Price lock stopped: ' + (e && e.message ? e.message : e), e && e.cooldown ? 'warn' : 'error', true);
      if (window.console) console.error('[supply-price-lock]', e);
    } finally {
      if (hid) setWorking(false);
      inst.__spl_busy = false;
    }
  }

  // HireHop asked us to slow down recently: say so and stop.
  function cooling(inst) {
    if (!inst.__spl_cooldownUntil || Date.now() >= inst.__spl_cooldownUntil) return false;
    var mins = Math.ceil((inst.__spl_cooldownUntil - Date.now()) / 60000);
    showBar(inst, '\uD83D\uDD12 HireHop asked us to slow down. Try again in about ' + mins + ' minute' + (mins === 1 ? '' : 's') + '.', 'warn', true);
    return true;
  }

  // Saves the job's lock fields through the job's own Edit box (kept invisible).
  async function saveJobFields(inst, on, amount, ver) {
    // HireHop only builds the job Edit box the first time Edit is pressed.
    $('#edit_btn').first().trigger('click');
    var open = await waitFor(function () {
      var j = $('#edit_dialog').data('customJob_edit');
      return j && j.element.dialog('isOpen');
    }, 8000);
    var je = $('#edit_dialog').data('customJob_edit');
    if (!open || !je) failWith('could not open the job Edit box', inst);
    await sleep(500);
    // The Edit box reads its custom fields from the boxes on screen, so tick and
    // fill those (the time is stamped by get_save_params when a lock is set).
    var $fields = je.custom_fields_container.find(':input.custom_field');
    var byName = function (n) {
      return $fields.filter(function () { var f = $(this).data('field'); return f && f.NAME === n; }).first();
    };
    var $lock = byName(F.JLOCK);
    if (!$lock.length) failWith('could not find the Job Price Locked? field in the job Edit box', inst);
    $lock.prop('checked', !!on).trigger('change');
    if (on) byName(F.JAMT).val(amount.toFixed(2)).trigger('change');
    var $ver = byName(F.JVER);
    if ($ver.length) $ver.val(on ? (ver || '') : '').trigger('change');
    window.__spl_jobVer = on ? (ver || '') : '';
    await sleep(200);
    je.save_job_form();
    var closed = await waitFor(function () { return !je.element.dialog('isOpen'); }, 20000);
    window.__spl_jobVer = undefined;
    if (!closed) failWith('saving the job did not finish', inst);
    await sleep(STEP_DELAY_MS);
  }

  // Accept the current prices as the locked prices. Only headings that are off
  // their price (and new headings while the job is locked) are saved.
  async function relock(inst, opts) {
    if (inst.__spl_busy) return;
    var tree = inst.items_to_supply_tree.jstree(true);
    if (!tree || cooling(inst)) return;
    opts = opts || {};
    inst.__spl_busy = true;
    var hid = false;
    var say = function (t) { showBar(inst, '\uD83D\uDD12 ' + t, 'info'); };
    try {
      setWorking(true); hid = true;
      if (inst.__spl_jobSeen !== undefined && inst.__spl_jobSeen !== jobLockInfo(inst).locked) {
        await syncJobLock(inst, tree, say);
        await sleep(600);
      }
      var job = jobLockInfo(inst);
      var jobOn = job.locked || !!opts.jobOn;
      var todo = [];
      headingNodes(tree).forEach(function (h) {
        var info = headingLockInfo(h);
        var atoms = headingAtoms(inst, tree, h);
        var total = sumAtoms(inst, atoms);
        if (info.locked) {
          if (Math.abs(total - info.amount) >= TOLERANCE) todo.push({ head: h, amount: total });
        } else if (jobOn) {
          todo.push({ head: h, amount: total });
        }
      });
      for (var i = 0; i < todo.length; i++) {
        say('Re-locking ' + todo[i].head.data.title + ' at ' + money(todo[i].amount) + ' (' + (i + 1) + ' of ' + todo.length + ')\u2026');
        inst.__spl_force = { id: todo[i].head.id, amount: todo[i].amount, ver: '' };
        try { await setHeadingLock(inst, tree, todo[i].head, true); } finally { inst.__spl_force = null; }
      }
      if (jobOn) {
        var jobTotal = sumAtoms(inst, allAtoms(inst, tree));
        if (!job.locked || todo.length || Math.abs(jobTotal - job.amount) >= TOLERANCE) {
          say('Re-locking the job at ' + money(jobTotal) + '\u2026');
          await saveJobFields(inst, true, jobTotal, '');
          await waitFor(function () { return jobLockInfo(inst).locked; }, 5000);
          inst.__spl_jobSeen = true;
        }
      }
      var s = idleSummary(inst, tree);
      showBar(inst, todo.length || jobOn ? s : '\uD83D\uDD12 Nothing to re-lock: every locked heading is already at its locked price.', s ? 'ok' : 'info');
    } catch (e) {
      showBar(inst, '\uD83D\uDD12 Re-lock stopped: ' + (e && e.message ? e.message : e), e && e.cooldown ? 'warn' : 'error', true);
      if (window.console) console.error('[supply-price-lock]', e);
    } finally {
      if (hid) setWorking(false);
      inst.__spl_force = null;
      inst.__spl_busy = false;
    }
  }

  // Lock to new version: lock the job and every heading at the current prices and tag
  // them with the version the quote / confirmation will print (archive count + 1).
  async function sendLock(inst) {
    if (inst.__spl_busy) return;
    var tree = inst.items_to_supply_tree.jstree(true);
    if (!tree || cooling(inst)) return;
    inst.__spl_busy = true;
    var hid = false;
    var say = function (t) { showBar(inst, '\uD83D\uDD12 ' + t, 'info'); };
    try {
      say('Checking the version number\u2026');
      var tag = await nextVersion();
      setWorking(true); hid = true;
      var tagHeads = hasField('items_heading', F.VER);
      var todo = [];
      headingNodes(tree).forEach(function (h) {
        var info = headingLockInfo(h);
        var total = sumAtoms(inst, headingAtoms(inst, tree, h));
        if (!info.locked || Math.abs(total - info.amount) >= TOLERANCE || (tagHeads && info.ver !== tag)) {
          todo.push({ head: h, amount: total });
        }
      });
      for (var i = 0; i < todo.length; i++) {
        say('Locking ' + todo[i].head.data.title + ' at ' + money(todo[i].amount) + ' as ' + tag + ' (' + (i + 1) + ' of ' + todo.length + ')\u2026');
        inst.__spl_force = { id: todo[i].head.id, amount: todo[i].amount, ver: tag };
        try { await setHeadingLock(inst, tree, todo[i].head, true); } finally { inst.__spl_force = null; }
      }
      var jobTotal = sumAtoms(inst, allAtoms(inst, tree));
      say('Locking the job at ' + money(jobTotal) + ' as ' + tag + '\u2026');
      await saveJobFields(inst, true, jobTotal, tag);
      await waitFor(function () { var j = jobLockInfo(inst); return j.locked && (!hasField('job', F.JVER) || j.ver === tag); }, 5000);
      inst.__spl_jobSeen = true;
      // The new version is the archive (a copy of the supply list as locked).
      say('Saving ' + tag + '\u2026');
      var desc = 'Quote sent - ' + tag + ' - ' + new Date().toLocaleDateString('en-GB');
      var ok = await saveArchive(desc);
      if (!ok) throw new Error('the prices are locked as ' + tag + ' but HireHop did not save the archive "' + desc + '"');
      refreshArchiveTab();
      showBar(inst, '\uD83D\uDD12 Saved ' + tag + ' at ' + money(jobTotal) + ' (archive \u201c' + desc + '\u201d). Print or email the quote: it will show Version ' + tag.slice(1) + '.', 'ok');
    } catch (e) {
      showBar(inst, '\uD83D\uDD12 Lock to new version stopped: ' + (e && e.message ? e.message : e), e && e.cooldown ? 'warn' : 'error', true);
      if (window.console) console.error('[supply-price-lock]', e);
    } finally {
      if (hid) setWorking(false);
      inst.__spl_force = null;
      inst.__spl_busy = false;
    }
  }

  // ------------------------------------------------- Save quote to Files

  function quoteOptsKey() { return 'patch-quote-opts-' + (window.job_data ? window.job_data.ID : ''); }

  function encodeOpts(o) {
    return 'v1:' + QOPTS.filter(function (q) { return o[q[0]]; }).map(function (q) { return q[1]; }).join('');
  }

  function decodeOpts(text) {
    var m = /^v1:([A-Za-z]*)$/.exec($.trim(text || ''));
    if (!m) return null;
    var o = {};
    QOPTS.forEach(function (q) { o[q[0]] = m[1].indexOf(q[1]) > -1; });
    return o;
  }

  function jobFieldValue(inst, name) {
    var cf = jobCustomFields(inst || { options: {} }) || {};
    return cf[name] && cf[name].value ? String(cf[name].value) : '';
  }

  // The ticks as last used for this job: the quote on screen (this browser) first,
  // then the ones saved on the job, then the template's defaults.
  function readQuoteOpts(inst) {
    var o = {};
    QOPTS.forEach(function (q) { o[q[0]] = !!QDEFAULT[q[0]]; });
    var fromJob = decodeOpts(jobFieldValue(inst, F.QOPTS));
    if (fromJob) $.extend(o, fromJob);
    try {
      var saved = JSON.parse(localStorage.getItem(quoteOptsKey()) || 'null');
      if (saved && typeof saved === 'object') QOPTS.forEach(function (q) { if (typeof saved[q[0]] === 'boolean') o[q[0]] = saved[q[0]]; });
    } catch (e) { /* no storage */ }
    return o;
  }

  function writeLocalOpts(o) {
    try {
      var saved = JSON.parse(localStorage.getItem(quoteOptsKey()) || 'null') || {};
      QOPTS.forEach(function (q) { saved[q[0]] = !!o[q[0]]; });
      localStorage.setItem(quoteOptsKey(), JSON.stringify(saved));
    } catch (e) { /* no storage */ }
  }

  function optsSummary(o, short) {
    var on = QOPTS.filter(function (q) { return o[q[0]]; }).map(function (q) { return short ? q[3] : q[2]; });
    return on.length ? on.join(', ') : 'none';
  }



  function openSaveDialog(inst) {
    if (inst.__spl_busy) return;
    var job = jobLockInfo(inst);
    if (!job.ver) { showBar(inst, '\uD83D\uDD12 Lock to new version first: the quote is still a Draft.', 'warn', ['sendq']); return; }
    if (!fieldDefinition('job', F.QOPTS)) {
      showBar(inst, '\uD83D\uDD12 Save quote to Files needs the job custom field \u201c' + F.QOPTS + '\u201d (Text). Create it in Settings, then reload the job.', 'warn');
      return;
    }
    var tree = inst.items_to_supply_tree.jstree(true);
    var p = tree ? pendingSummary(inst, tree) : { off: [] };
    if ((p.off.length || p.jobOff || p.fresh.length) &&
        !window.confirm('Some prices have changed since ' + job.ver + ' was locked, so this PDF won\u2019t match ' + job.ver + '.\n\nSave it anyway?')) return;

    var opts = readQuoteOpts(inst);
    var $d = $('<div class="spl_save_dlg">').css({ fontSize: '13px' });
    $('<div>').css({ marginBottom: '8px' }).text('Quote ' + job.ver + ' \u2013 choose what goes on this PDF:').appendTo($d);
    var $grid = $('<div>').css({ columns: 2, columnGap: '18px' }).appendTo($d);
    var boxes = {};
    QOPTS.forEach(function (q) {
      var $l = $('<label>').css({ display: 'block', breakInside: 'avoid', margin: '3px 0', cursor: 'pointer' }).appendTo($grid);
      boxes[q[0]] = $('<input type="checkbox">').prop('checked', !!opts[q[0]]).css({ marginRight: '6px' }).appendTo($l)
        .on('change', function () {
          if (this.checked && QCLASH[q[0]]) QCLASH[q[0]].forEach(function (k) { boxes[k].prop('checked', false); });
        });
      $('<span>').text(q[2]).appendTo($l);
    });
    // What's changed: becomes the file's description (HireHop keeps about 45 characters).
    var $dl = $('<label>').css({ display: 'block', marginTop: '10px', paddingTop: '8px', borderTop: '1px solid #ddd' }).appendTo($d);
    $('<div>').css({ marginBottom: '3px' }).text('What\u2019s changed (goes in the file\u2019s description):').appendTo($dl);
    var $desc = $('<input type="text" maxlength="45">').attr('placeholder', 'e.g. Added 2 x D40, removed monitors')
      .css({ width: '100%', boxSizing: 'border-box', padding: '3px 6px' }).appendTo($dl)
      .on('keydown keyup keypress', function (e) { e.stopPropagation(); });
    var $cnt = $('<div>').css({ fontSize: '11px', color: '#777', textAlign: 'right' }).text('0 / 45').appendTo($dl);
    $desc.on('input', function () { $cnt.text(this.value.length + ' / 45'); });
    var $portal = null;
    if (fieldDefinition('files', F.PORTAL)) {
      var $pl = $('<label>').css({ display: 'block', marginTop: '10px', paddingTop: '8px', borderTop: '1px solid #ddd', cursor: 'pointer' }).appendTo($d);
      $portal = $('<input type="checkbox">').prop('checked', true).css({ marginRight: '6px' }).appendTo($pl);
      $('<span>').text('Show in client portal').appendTo($pl);
    }
    $d.dialog({
      title: 'Save quote ' + job.ver + ' to Files', modal: true, width: 560,
      close: function () { $d.dialog('destroy').remove(); },
      buttons: [
        { text: 'Cancel', click: function () { $d.dialog('close'); } },
        { text: 'Save PDF to Files', click: function () {
          var chosen = {};
          QOPTS.forEach(function (q) { chosen[q[0]] = boxes[q[0]].prop('checked'); });
          var portal = $portal ? $portal.prop('checked') : null;
          var what = $.trim($desc.val());
          $d.dialog('close');
          saveQuoteToFiles(inst, chosen, portal, what);
        } }
      ]
    });
  }

  // Saves one text custom field on the job through its own Edit box (kept invisible).
  async function saveJobText(inst, name, value) {
    $('#edit_btn').first().trigger('click');
    var open = await waitFor(function () {
      var j = $('#edit_dialog').data('customJob_edit');
      return j && j.element.dialog('isOpen');
    }, 8000);
    var je = $('#edit_dialog').data('customJob_edit');
    if (!open || !je) failWith('could not open the job Edit box', inst);
    await sleep(500);
    var $box = je.custom_fields_container.find(':input.custom_field').filter(function () {
      var f = $(this).data('field'); return f && f.NAME === name;
    }).first();
    // A field hidden from the Edit box has no box: the save adds it (see patchJobEdit).
    if ($box.length) $box.val(value).trigger('change');
    window.__spl_jobText = {};
    window.__spl_jobText[name] = value;
    await sleep(200);
    try {
      je.save_job_form();
      var closed = await waitFor(function () { return !je.element.dialog('isOpen'); }, 20000);
      if (!closed) failWith('saving the job did not finish', inst);
    } finally { window.__spl_jobText = undefined; }
    var saved = await waitFor(function () { return jobFieldValue(inst, name) === value; }, 6000);
    if (!saved) throw new Error('HireHop did not keep the job field \u201c' + name + '\u201d');
  }

  async function listFiles() {
    var id = window.job_data && window.job_data.ID;
    var r = await fetch('/php_functions/attach_list.php?' + $.param({ main_id: id, type: 1, page: 1, rows: 500 }), { credentials: 'same-origin' })
      .then(function (x) { return x.json(); });
    return (r && r.data) || [];
  }

  async function saveQuoteToFiles(inst, opts, portal, what) {
    if (inst.__spl_busy || cooling(inst)) return;
    inst.__spl_busy = true;
    var say = function (t) { showBar(inst, '\uD83D\uDCC4 ' + t, 'info'); };
    var id = window.job_data && window.job_data.ID;
    try {
      var ver = jobLockInfo(inst).ver;
      // 1. The ticks: on screen (this browser) and on the job (for HireHop's PDF maker).
      writeLocalOpts(opts);
      var code = encodeOpts(opts);
      if (jobFieldValue(inst, F.QOPTS) !== code) {
        say('Saving the ticks on the job\u2026');
        setWorking(true);
        try { await saveJobText(inst, F.QOPTS, code); } finally { setWorking(false); }
      }
      // 2. The PDF, made by HireHop from the quote document.
      say('Making the ' + ver + ' PDF\u2026');
      var q = $.param({ main_id: id, type: 1, sub_id: 0, sub_type: 0, doc: QUOTE_DOC_ID, format: 'pdf', stn: 0, or: 0, ps: 'a4',
        tz: window.timezone || 'Europe/London', local: window.moment ? window.moment().format('YYYY-MM-DD HH:mm:ss') : '' });
      var res = await fetch('/modules/docmaker/merge-pdf-CHROMIUM.php?' + q, { credentials: 'same-origin' });
      var blob = await res.blob();
      var head = await blob.slice(0, 5).text();
      if (!res.ok || head !== '%PDF-') throw new Error('HireHop did not make the PDF');
      // 3. Upload it to Files.
      var date = window.moment ? window.moment().format('DD-MM-YYYY') : new Date().toLocaleDateString('en-GB').replace(/\//g, '-');
      var names = (await listFiles()).map(function (f) { return String(f.NAME); });
      var base = 'Quote ' + ver + ' - ' + date, name = base + '.pdf', n = 2;
      while (names.indexOf(name) > -1) name = base + ' (' + (n++) + ').pdf';
      say('Saving ' + name + ' to Files\u2026');
      var fd = new FormData();
      fd.append('file', new File([blob], name, { type: 'application/pdf' }));
      fd.append('main_id', id);
      fd.append('type', 1);
      var up = await fetch('/php_functions/attach_upload.php', { method: 'POST', body: fd, credentials: 'same-origin' }).then(function (x) { return x.json(); });
      if (!up || !up.id) throw new Error('HireHop did not take the file' + (up && up.error ? ' (' + up.error + ')' : ''));
      // 4. Description (what went on it) and the portal tick.
      var cf = {};
      var pdef = fieldDefinition('files', F.PORTAL);
      if (pdef && portal !== null) cf[F.PORTAL] = { type: pdef.TYPE || 'boolean', value: portal ? '1' : '0' };
      var tdef = fieldDefinition('files', F.TICKS);
      if (tdef) cf[F.TICKS] = { type: tdef.TYPE || 'string', value: optsSummary(opts) };
      var desc = String(what || '').slice(0, 45);
      // HireHop adds the extension back on to the name itself.
      var body = $.param({ ID: up.id, MAIN_ID: id, TYPE: 1, LINK: '', NAME: name.replace(/\.pdf$/i, ''), DESCRIPTION: desc,
        CUSTOM_FIELDS: JSON.stringify(cf), local: window.moment ? window.moment().format('YYYY-MM-DD HH:mm:ss') : '', tz: window.timezone || '' });
      var ed = await fetch('/php_functions/attach_save_edit.php', { method: 'POST', credentials: 'same-origin',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: body }).then(function (x) { return x.json(); }).catch(function () { return null; });
      refreshFilesTab();
      if (!ed || ed.error) {
        showBar(inst, '\uD83D\uDCC4 Saved ' + name + ' to Files, but its description' + (pdef ? ' and portal tick' : '') + ' didn\u2019t save. Edit it in the Files tab.', 'warn');
      } else {
        showBar(inst, '\uD83D\uDCC4 Saved ' + name + ' to Files' + (pdef && portal ? ' (shown in the client portal)' : '') + '. Ticks: ' + optsSummary(opts) + '.', 'ok');
      }
    } catch (e) {
      showBar(inst, '\uD83D\uDCC4 Save quote to Files stopped: ' + (e && e.message ? e.message : e), e && e.cooldown ? 'warn' : 'error');
      if (window.console) console.error('[supply-price-lock]', e);
    } finally {
      inst.__spl_busy = false;
    }
  }

  function refreshFilesTab() {
    try {
      $('*').filter(function () { return !!$(this).data('customAttachments'); }).each(function () {
        var w = $(this).data('customAttachments');
        if (w && typeof w.refresh === 'function') w.refresh();
      });
      var $a = $('a[href="#files_tab"]');
      var m = /\((\d+)\)/.exec($a.text());
      if (m) $a.text($a.text().replace(/\(\d+\)/, '(' + (parseInt(m[1], 10) + 1) + ')'));
    } catch (e) { /* only cosmetic */ }
  }

  // Save an archive on this job (HireHop keeps a copy of the supply list in it).
  async function saveArchive(desc) {
    var id = window.job_data && window.job_data.ID;
    try {
      var r = await fetch('/php_functions/archive_insert.php', {
        method: 'POST', credentials: 'same-origin',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'job=' + encodeURIComponent(id) + '&desc=' + encodeURIComponent(desc)
      });
      if (!r.ok) return false;
      var t = await r.text();
      return !/error|warning/i.test(t);
    } catch (e) { return false; }
  }

  // Update the Archive tab's count and list, if HireHop has built it.
  function refreshArchiveTab() {
    try {
      var $a = $('a[href="#archives_tab"]');
      var m = /\((\d+)\)/.exec($a.text());
      if (m) $a.text($a.text().replace(/\(\d+\)/, '(' + (parseInt(m[1], 10) + 1) + ')'));
      if (window.job_data && window.job_data.ARCHIVES !== undefined) window.job_data.ARCHIVES = String(intval0(window.job_data.ARCHIVES) + 1);
      $('.custom_archiveFrame, :data(customArchive)').each(function () {
        var w = $(this).data('customArchive');
        if (w && typeof w.refresh === 'function') w.refresh();
      });
    } catch (e) { /* only cosmetic */ }
  }

  // Unlock the job; the check that follows then unlocks every heading.
  async function unlockJob(inst) {
    if (inst.__spl_busy) return;
    var tree = inst.items_to_supply_tree.jstree(true);
    if (!tree || cooling(inst)) return;
    inst.__spl_busy = true;
    var hid = false;
    var ok = false;
    try {
      setWorking(true); hid = true;
      showBar(inst, '\uD83D\uDD12 Unlocking the job\u2026', 'info');
      await saveJobFields(inst, false);
      await waitFor(function () { return !jobLockInfo(inst).locked; }, 5000);
      ok = true;
    } catch (e) {
      showBar(inst, '\uD83D\uDD12 Unlock stopped: ' + (e && e.message ? e.message : e), e && e.cooldown ? 'warn' : 'error', true);
      if (window.console) console.error('[supply-price-lock]', e);
    } finally {
      if (hid) setWorking(false);
      inst.__spl_busy = false;
    }
    if (ok) await runCheck(inst);
  }

  // What is currently off its locked price (or waiting on the job lock)?
  function pendingSummary(inst, tree) {
    var off = [];
    headingNodes(tree).forEach(function (h) {
      var info = headingLockInfo(h);
      if (!info.locked) return;
      var total = sumAtoms(inst, headingAtoms(inst, tree, h));
      if (Math.abs(total - info.amount) >= TOLERANCE) {
        off.push(h.data.title + ' (now ' + money(total) + ', locked ' + money(info.amount) + ')');
      }
    });
    var job = jobLockInfo(inst);
    var jobPending = inst.__spl_jobSeen !== undefined && inst.__spl_jobSeen !== job.locked;
    // New headings added while the job is locked have no locked price yet.
    var fresh = [];
    var jobOff = null;
    if (job.locked && !jobPending) {
      headingNodes(tree).forEach(function (h) {
        if (!headingLockInfo(h).locked) fresh.push(h.data.title);
      });
      var jobTotal = sumAtoms(inst, allAtoms(inst, tree));
      if (Math.abs(jobTotal - job.amount) >= TOLERANCE) jobOff = { total: jobTotal, amount: job.amount };
    }
    return { off: off, jobPending: jobPending, fresh: fresh, jobOff: jobOff };
  }

  function refreshStatus(inst) {
    if (inst.__spl_busy) return;
    var tree = inst.items_to_supply_tree.jstree(true);
    if (!tree) return;
    if (inst.__spl_jobSeen === undefined) inst.__spl_jobSeen = jobLockInfo(inst).locked;
    var p = pendingSummary(inst, tree);
    if (p.off.length || p.jobPending || p.fresh.length || p.jobOff) {
      var msg = [];
      if (p.jobPending) {
        msg.push(jobLockInfo(inst).locked ? 'Job price lock is on, so every heading will be locked' : 'Job price lock is off, so every heading will be unlocked');
      }
      if (p.off.length) msg.push('Off the locked price: ' + p.off.join('; '));
      if (p.fresh.length) msg.push('Not locked yet: ' + p.fresh.join(', '));
      if (p.jobOff) msg.push('Job total is ' + money(p.jobOff.total) + ' (locked ' + money(p.jobOff.amount) + ')');
      var btns = [];
      if (p.off.length || p.jobPending) btns.push('apply');
      if (p.off.length || p.fresh.length || p.jobOff) btns.push('relock');
      btns.push('sendq', 'savepdf');
      showBar(inst, '\uD83D\uDD12 ' + msg.join('. ') + '.', 'warn', btns);
    } else {
      var s = idleSummary(inst, tree);
      showBar(inst, s || '\uD83D\uDD13 No price locks on this job.', s ? 'ok' : 'info', ['sendq', 'savepdf']);
    }
  }

  // Changes no longer trigger price adjustments by themselves: the status bar
  // shows what is off and the Apply price locks button does the work.
  function schedule(inst) {
    if (inst.__spl_busy) return;
    clearTimeout(inst.__spl_timer);
    inst.__spl_timer = setTimeout(function () { refreshStatus(inst); }, 400);
  }

  // A small badge on each locked heading row: lock icon and the locked price.
  // Turns red when the heading is not (yet) at that price.
  function decorate(inst) {
    var tree = inst.items_to_supply_tree && inst.items_to_supply_tree.jstree(true);
    if (!tree) return;
    headingNodes(tree).forEach(function (h) {
      var $li = tree.get_node(h.id, true);
      if (!$li || !$li.length) return;
      var $a = $li.children('.jstree-anchor').first();
      if (!$a.length) return;
      // The row is a table inside the anchor; the heading name is in its first cell.
      var $host = $a.find('td.name_cell > div').first();
      if (!$host.length) $host = $a;
      // Headings that contain other headings show everything inside them (ex VAT)
      // inline after the heading name, just after the lock badge.
      var ru = rollupTotal(inst, tree, h);
      var $ruOld = $a.find('.spl_rollup');
      if ($ruOld.length && !$ruOld.first().parent().is($host)) { $ruOld.remove(); $ruOld = $(); }
      if (!ru.subs) {
        $ruOld.remove();
      } else {
        var $ru = $ruOld.length ? $ruOld.first() : $('<span class="spl_rollup">').appendTo($host);
        $ru.css({
          marginLeft: '10px', whiteSpace: 'nowrap', fontWeight: 'bold', fontStyle: 'italic', fontSize: '12px', color: '#1f4e79'
        }).attr('title', 'Everything inside ' + h.data.title + ', including its ' + ru.subs + ' sub-heading' + (ru.subs === 1 ? '' : 's') + ', ex VAT')
          .text('All inside ' + money(ru.total));
      }

      var info = headingLockInfo(h);
      var $old = $a.find('.spl_badge');
      if ($old.length && !$old.first().parent().is($host)) { $old.remove(); $old = $(); }
      if (!info.locked) { $old.remove(); return; }
      var total = sumAtoms(inst, headingAtoms(inst, tree, h));
      var off = Math.abs(total - info.amount) >= TOLERANCE;
      var text = '\uD83D\uDD12 ' + money(info.amount) + (off ? ' (now ' + money(total) + ')' : '');
      var $b = $old.length ? $old.first() : $('<span class="spl_badge">');
      if (!$old.length) { var $ruNow = $host.find('.spl_rollup').first(); if ($ruNow.length) $b.insertBefore($ruNow); else $b.appendTo($host); }
      $b.css({
        marginLeft: '10px', padding: '0 6px', borderRadius: '9px', fontSize: '11px', whiteSpace: 'nowrap',
        border: '1px solid ' + (off ? '#e07070' : '#7bc47f'),
        background: off ? '#fdecea' : '#effaf0',
        color: '#333'
      }).attr('title', (off ? 'Locked price ' + money(info.amount) + ' - waiting to adjust' : 'Price locked at ' + money(info.amount)) +
        (info.ver ? ', ' + info.ver : '') +
        (niceTime(cfValue(h.data, F.TIME)) ? ' (locked ' + niceTime(cfValue(h.data, F.TIME)) + ')' : '')).text(text);
    });
  }

  // ------------------------------------------------------------------ search

  var SEARCH_FIELDS = ['title', 'alt_title', 'PART_NUMBER', 'ADDITIONAL', 'TECHNICAL', 'DESCRIPTION', 'BARCODES'];

  function injectStyle() {
    if (document.getElementById('spl_search_style')) return;
    var st = document.createElement('style');
    st.id = 'spl_search_style';
    st.textContent = '.jstree-anchor.spl_hit { background: #fff3a3 !important; } ' +
      '.jstree-anchor.spl_hit_cur { background: #ffd24d !important; box-shadow: inset 0 0 0 2px #e0a050; }';
    document.head.appendChild(st);
  }

  function searchText(node) {
    var d = node.data || {};
    var parts = [];
    SEARCH_FIELDS.forEach(function (f) { if (d[f]) parts.push(String(d[f])); });
    return parts.join(' ').toLowerCase();
  }

  function setCount(inst) {
    if (!inst.__spl_count) return;
    var n = (inst.__spl_hits || []).length;
    var terms = (inst.__spl_query || '').trim();
    inst.__spl_count.text(n === 1 ? '1 row' : (n ? (inst.__spl_hitIdx + 1) + ' of ' + n + ' rows' : (terms ? 'No matches' : '')));
  }

  function paintHits(inst) {
    var $t = inst.items_to_supply_tree;
    var tree = $t && $t.jstree(true);
    if (!tree) return;
    var hits = inst.__spl_hits || [];
    if (!hits.length && !inst.__spl_painted) return;
    $t.find('.spl_hit, .spl_hit_cur').removeClass('spl_hit spl_hit_cur');
    hits.forEach(function (id, i) {
      var $li = tree.get_node(id, true);
      if ($li && $li.length) $li.children('.jstree-anchor').first().addClass(i === inst.__spl_hitIdx ? 'spl_hit spl_hit_cur' : 'spl_hit');
    });
    inst.__spl_painted = hits.length > 0;
  }

  function scrollToHit(inst) {
    var tree = inst.items_to_supply_tree.jstree(true);
    var id = (inst.__spl_hits || [])[inst.__spl_hitIdx];
    if (!id) return;
    var $li = tree.get_node(id, true);
    var a = $li && $li.length ? $li.children('.jstree-anchor')[0] : null;
    if (a && a.scrollIntoView) a.scrollIntoView({ block: 'center' });
  }

  function stepHit(inst, dir) {
    var n = (inst.__spl_hits || []).length;
    if (!n) return;
    inst.__spl_hitIdx = (inst.__spl_hitIdx + dir + n) % n;
    paintHits(inst);
    setCount(inst);
    scrollToHit(inst);
  }

  // Highlight lines matching every word typed (name, part number, descriptions,
  // barcodes), kit contents included. quiet = re-check after a change to the
  // list: no opening of kits and no scrolling.
  function runSearch(inst, query, quiet) {
    var tree = inst.items_to_supply_tree.jstree(true);
    if (!tree) return;
    inst.__spl_query = query || '';
    var terms = inst.__spl_query.toLowerCase().split(/\s+/).filter(Boolean);
    var hits = [];
    if (terms.length) {
      tree.get_json('#', { flat: true }).forEach(function (j) {
        var n = tree.get_node(j.id);
        if (!n || !n.data) return;
        var t = searchText(n);
        if (terms.every(function (w) { return t.indexOf(w) > -1; })) hits.push(n.id);
      });
    }
    inst.__spl_hits = hits;
    inst.__spl_hitIdx = hits.length ? Math.min(Math.max(inst.__spl_hitIdx || 0, 0), hits.length - 1) : -1;
    if (!quiet) inst.__spl_hitIdx = hits.length ? 0 : -1;

    if (!quiet) {
      inst.__spl_opened = inst.__spl_opened || [];
      if (!terms.length) {
        // Search cleared: close what the search opened.
        inst.__spl_opened.forEach(function (id) {
          var n = tree.get_node(id);
          if (n && tree.is_open(n)) tree.close_node(n, 0);
        });
        inst.__spl_opened = [];
      }
      hits.forEach(function (id) {
        var p = tree.get_node(id).parent;
        while (p && p !== '#') {
          var pn = tree.get_node(p);
          if (pn && !tree.is_open(pn)) {
            tree.open_node(pn, false, 0);
            if (inst.__spl_opened.indexOf(pn.id) < 0) inst.__spl_opened.push(pn.id);
          }
          p = pn ? pn.parent : null;
        }
      });
    }
    paintHits(inst);
    setCount(inst);
    if (!quiet && hits.length) scrollToHit(inst);
  }

  function refreshHits(inst) {
    if (inst.__spl_query && !inst.__spl_busy) runSearch(inst, inst.__spl_query, true);
  }

  function ensureSearch(inst) {
    var $row = inst.__spl_search;
    if ($row && $row.length && $.contains(document, $row[0])) return;
    if (!inst.element || !inst.element.length) return;
    var bar = inst.__spl_bar;
    if (!bar || !bar.length || !$.contains(document, bar[0])) bar = inst.__spl_bar = createBar(inst);
    injectStyle();
    $row = inst.__spl_search = $('<div class="spl_search">').css({ display: 'flex', alignItems: 'center', fontSize: '12px', marginLeft: 'auto', flex: '0 0 auto', paddingLeft: '10px' });
    var $in = $('<input type="search" class="spl_search_input" placeholder="Search items (kit contents too)">')
      .attr('title', 'Searches item names, item codes and descriptions, kit contents included')
      .css({ flex: '0 1 300px', width: '300px', padding: '3px 6px', marginRight: '6px' }).val(inst.__spl_query || '');
    var $count = inst.__spl_count = $('<span class="spl_search_count">').attr('title', 'Rows that match (kit contents included)')
      .css({ color: '#555', minWidth: '90px', marginLeft: '6px', whiteSpace: 'nowrap' });
    var btn = function (label, title) {
      return $('<button type="button">').text(label).attr('title', title).css({ padding: '1px 8px', marginRight: '4px', cursor: 'pointer' });
    };
    var $prev = btn('\u25B2', 'Previous match (Shift+Enter)').on('click', function () { stepHit(inst, -1); });
    var $next = btn('\u25BC', 'Next match (Enter)').on('click', function () { stepHit(inst, 1); });
    var $clear = btn('Clear', 'Clear the search').on('click', function () { $in.val(''); runSearch(inst, ''); });
    var timer = null;
    $in.on('input', function () {
      clearTimeout(timer);
      timer = setTimeout(function () { runSearch(inst, $in.val()); }, 200);
    }).on('keydown', function (e) {
      e.stopPropagation();
      if (e.which === 13) { e.preventDefault(); stepHit(inst, e.shiftKey ? -1 : 1); }
      else if (e.which === 27) { $in.val(''); runSearch(inst, ''); }
    }).on('keyup keypress', function (e) { e.stopPropagation(); });
    $row.append($in, $prev, $next, $clear, $count);
    $row.appendTo(bar);
    var v = inst.__spl_view;
    if (!v || !v.text) {
      bar.css({ display: 'flex', flexWrap: 'wrap', alignItems: 'center', background: 'transparent', borderColor: 'transparent', padding: '0 8px' });
    }
    setCount(inst);
  }

  // ------------------------------------------------------------ Job tab status

  // A status line under the Job tab's custom fields, with the lock buttons.
  function renderJobPanel() {
    var $cell = $('#cutom_fields_cell');   // (sic) HireHop's own spelling
    if (!$cell.length) return;
    if (!$cell.is(':visible')) return;
    // The supply list is only built once the Supplying tab has been opened, so
    // until then the panel works from the job's own lock fields.
    var inst = findInst();
    var tree = inst && inst.items_to_supply_tree && inst.items_to_supply_tree.jstree(true);
    if (!tree) inst = inst || null;

    var job = jobLockInfo(inst || { options: {} });
    var cf = jobCustomFields(inst || { options: {} }) || {};
    var when = cf[F.JTIME] ? niceTime(cf[F.JTIME].value) : '';
    var nLocked = tree ? headingNodes(tree).filter(function (h) { return headingLockInfo(h).locked; }).length : 0;
    var busy = !!(inst && inst.__spl_busy);
    var head, detail = '', kind, btns = [];

    if (busy) {
      head = (inst.__spl_view && inst.__spl_view.text) || 'Working\u2026';
      kind = 'info';
    } else {
      if (job.locked) {
        head = '\uD83D\uDD12 Job price locked at ' + money(job.amount) + (job.ver ? ' as ' + job.ver : '') + (when ? ' (locked ' + when + ')' : '');
      } else {
        head = '\uD83D\uDD13 Job price not locked' + (nLocked ? ' (' + nLocked + ' heading' + (nLocked === 1 ? '' : 's') + ' locked individually)' : '');
      }
      if (!tree) {
        detail = 'Open the Supplying tab to see whether any heading is off its price.';
        kind = job.locked ? 'ok' : 'info';
        if (job.locked) btns.push('apply', 'relock');
        btns.push(job.locked ? 'unlock' : 'lock', 'sendq', 'savepdf');
      } else {
        var p = pendingSummary(inst, tree);
        var bits = [];
        if (p.jobPending) bits.push(job.locked ? 'every heading will be locked' : 'every heading will be unlocked');
        if (p.off.length) bits.push('Off the locked price: ' + p.off.join('; '));
        if (p.fresh.length) bits.push('Not locked yet: ' + p.fresh.join(', '));
        if (p.jobOff) bits.push('Job total is now ' + money(p.jobOff.total));
        var pending = p.off.length || p.jobPending || p.fresh.length || p.jobOff;
        detail = bits.length ? bits.join('. ') + '.' : (job.locked || nLocked ? 'Every locked heading is at its locked price.' : '');
        kind = pending ? 'warn' : (job.locked || nLocked ? 'ok' : 'info');
        if (inst.__spl_view && inst.__spl_view.kind === 'error' && inst.__spl_view.text) {
          detail = inst.__spl_view.text.replace(/^\uD83D\uDD12\s*/, '');
          kind = 'error';
        }
        if (p.off.length || p.jobPending) btns.push('apply');
        if (p.off.length || p.fresh.length || p.jobOff) btns.push('relock');
        btns.push(job.locked ? 'unlock' : 'lock', 'sendq', 'savepdf');
      }
    }

    var sig = [head, detail, kind, btns.join(','), busy].join('|');
    var $p = $('#spl_job_panel');
    if ($p.length && $.contains(document, $p[0]) && $p.data('sig') === sig) return;
    if (!$p.length || !$.contains(document, $p[0])) $p = $('<div id="spl_job_panel">').appendTo($cell);
    var c = COLOURS[kind];
    $p.empty().css({
      margin: '6px 4px', padding: '6px 10px', borderRadius: '4px', fontSize: '12px',
      border: '1px solid ' + c[1], background: c[0], color: '#333'
    }).data('sig', sig);
    $('<b>').text(head).appendTo($p);
    if (detail) $('<div>').css({ marginTop: '2px' }).text(detail).appendTo($p);
    if (btns.length) {
      var $row = $('<div>').css({ marginTop: '5px' }).appendTo($p);
      btns.forEach(function (name) { addButton($row, inst, name); });
      $row.children().first().css('marginLeft', 0);
    }
  }

  // -------------------------------------------------------------- patching

  function patch(inst) {
    if (inst.__spl_patched) return;
    inst.__spl_patched = true;

    // Re-check after every change HireHop makes to the list.
    var origUHT = inst.update_headings_totals;
    inst.update_headings_totals = function () {
      var r = origUHT.apply(this, arguments);
      schedule(inst);
      setTimeout(function () { decorate(inst); refreshHits(inst); }, 50);
      return r;
    };

    // Remember what a heading looked like when its edit box opened.
    var origEdit = inst.edit_item;
    inst.edit_item = function () {
      try {
        var sel = this.items_to_supply_tree.jstree('get_selected', true);
        if (sel.length === 1 && sel[0].data && sel[0].data.kind === 0) {
          inst.__spl_snap = {
            id: sel[0].id,
            locked: isTrue(cfValue(sel[0].data, F.LOCK)),
            amount: num(cfValue(sel[0].data, F.AMT))
          };
        } else {
          inst.__spl_snap = null;
        }
      } catch (e) { inst.__spl_snap = null; }
      return origEdit.apply(this, arguments);
    };

    // Ticking "Price Locked?" records the heading's current total.
    var origSIP = inst.save_item_params;
    inst.save_item_params = function () {
      var params = origSIP.apply(this, arguments);
      try {
        var snap = inst.__spl_snap;
        if (params && Number(params.kind) === 0 && snap && params.custom_fields && params.custom_fields[F.LOCK]) {
          var lockNow = isTrue(params.custom_fields[F.LOCK].value);
          var amtField = params.custom_fields[F.AMT];
          var amtNow = amtField ? num(amtField.value) : 0;
          var changed = false;
          var force = inst.__spl_force;
          if (lockNow && force && force.id === snap.id) {
            params.custom_fields[F.AMT] = { type: 'money', value: force.amount.toFixed(2) };
            changed = true;   // Re-lock at current prices
          } else if (lockNow && !snap.locked && Math.abs(amtNow - snap.amount) < TOLERANCE) {
            var tree = inst.items_to_supply_tree.jstree(true);
            var head = tree.get_node(snap.id);
            var total = sumAtoms(inst, headingAtoms(inst, tree, head));
            params.custom_fields[F.AMT] = { type: 'money', value: total.toFixed(2) };
            changed = true;
          } else if (lockNow && (!snap.locked || Math.abs(amtNow - snap.amount) >= TOLERANCE)) {
            changed = true;   // locked now, or a new price typed while locked
          }
          if (changed) {
            var when = stamp('items_heading', F.TIME);
            if (when) params.custom_fields[F.TIME] = when;
          }
          // Version tag: set by Lock for sending, cleared by any other lock change.
          if (hasField('items_heading', F.VER)) {
            if (lockNow && force && force.id === snap.id) params.custom_fields[F.VER] = verData(force.ver);
            else if (changed || (!lockNow && snap.locked)) params.custom_fields[F.VER] = verData('');
          }
        }
      } catch (e) {
        if (window.console) console.error('[supply-price-lock]', e);
      }
      return params;
    };

    schedule(inst);
  }

  // Ticking "Job Price Locked?" in the job's Edit box records the job's current
  // total (overwriting any old figure) unless a different amount was typed.
  function patchJobEdit() {
    var je = $.custom && $.custom.job_edit;
    if (!je || !je.prototype || je.prototype.__spl_patched) return;
    je.prototype.__spl_patched = true;
    var orig = je.prototype.get_save_params;
    je.prototype.get_save_params = function () {
      var params = orig.apply(this, arguments);
      try {
        var cf = params.custom_fields;
        if (cf && cf[F.JLOCK] && isTrue(cf[F.JLOCK].value)) {
          var old = (this.job_data && this.job_data.CUSTOM_FIELDS) || {};
          var wasLocked = !!old[F.JLOCK] && isTrue(old[F.JLOCK].value);
          var oldAmt = old[F.JAMT] ? num(old[F.JAMT].value) : 0;
          var nowAmt = cf[F.JAMT] ? num(cf[F.JAMT].value) : 0;
          if (!wasLocked && Math.abs(nowAmt - oldAmt) < TOLERANCE) {
            var inst = $('.custom_itemsFrame').first().data('customItems');
            var tree = inst && inst.items_to_supply_tree && inst.items_to_supply_tree.jstree(true);
            if (tree) cf[F.JAMT] = { type: 'money', value: sumAtoms(inst, allAtoms(inst, tree)).toFixed(2) };
          }
          if (!wasLocked || Math.abs(nowAmt - oldAmt) >= TOLERANCE) {
            var when = stamp('job', F.JTIME);
            if (when) cf[F.JTIME] = when;
            if (window.__spl_jobVer === undefined && hasField('job', F.JVER)) cf[F.JVER] = verData('');
          }
        }
        // Text fields set by the plugin (e.g. quote_options, which is hidden from the Edit box).
        if (cf && window.__spl_jobText) $.each(window.__spl_jobText, function (k, v) { cf[k] = { type: 'string', value: v }; });
        // Lock to new version / Re-lock / Unlock say what the version should be.
        if (cf && window.__spl_jobVer !== undefined && hasField('job', F.JVER)) cf[F.JVER] = verData(window.__spl_jobVer);
        else if (cf && cf[F.JLOCK] && !isTrue(cf[F.JLOCK].value) && hasField('job', F.JVER)) cf[F.JVER] = verData('');
      } catch (e) {
        if (window.console) console.error('[supply-price-lock]', e);
      }
      return params;
    };
  }

  function scan() {
    patchJobEdit();
    try { renderJobPanel(); } catch (e) { if (window.console) console.error('[supply-price-lock]', e); }
    $('.custom_itemsFrame').each(function () {
      var inst = $(this).data('customItems');
      if (!inst || !inst.items_to_supply_tree || inst.__spl_patched) return;
      if (inst.options.doc_type !== 1 || inst.options.read_only) return;
      if (typeof inst.update_headings_totals !== 'function') return;
      patch(inst);
    });
    $('.custom_itemsFrame').each(function () {
      var inst = $(this).data('customItems');
      if (inst && inst.__spl_patched) { decorate(inst); ensureSearch(inst); paintHits(inst); }
      if (inst && inst.__spl_patched && !inst.__spl_busy && inst.__spl_jobSeen !== undefined &&
          inst.__spl_jobSeen !== jobLockInfo(inst).locked) schedule(inst);
    });
  }

  setInterval(scan, SCAN_INTERVAL_MS);
  scan();
})();
