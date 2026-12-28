/**
 * Setu Store recommendations – the rows.
 *
 * Fills every "Recommendations" block on the page: asks the app (through the
 * store's own address, /apps/setu-seller/recs) which products to show to
 * this visitor and puts the cards it gets back into the row.
 *
 *  - Rows are filled one after another, so no product appears in two rows.
 *  - A row far down the page is filled when the visitor scrolls near it.
 *  - If the app does not answer within 4 seconds, the row keeps its fallback
 *    products or hides, and the next row gets its turn. An answer that comes
 *    later is still shown. Nothing here can hold up or break the page.
 *  - The visitor id is sent only if the cookie exists, and it exists only for
 *    visitors who accepted tracking. Everyone else gets the general lists.
 *  - Cards that were actually seen are reported to the pixel, which again only
 *    runs with consent.
 */
(function () {
  'use strict';
  if (window.__setuDiscoveryRecs) return;
  window.__setuDiscoveryRecs = true;

  var TIMEOUT_MS = 4000;
  var shown = []; // product ids already placed in a row on this page
  var queue = [];
  var busy = false;

  function cookie(name) {
    var match = document.cookie.match(new RegExp('(?:^|; )' + name + '=([^;]*)'));
    return match ? decodeURIComponent(match[1]) : '';
  }

  function publish(name, data) {
    try {
      var privacy = window.Shopify && window.Shopify.customerPrivacy;
      if (privacy && typeof privacy.analyticsProcessingAllowed === 'function' && !privacy.analyticsProcessingAllowed()) return;
      var analytics = window.Shopify && window.Shopify.analytics;
      if (analytics && typeof analytics.publish === 'function') analytics.publish(name, data);
    } catch (e) {
      /* never break the page */
    }
  }

  // --- Which cards were seen --------------------------------------------------
  var seenTimer = null;
  var seen = typeof IntersectionObserver === 'function'
    ? new IntersectionObserver(function (entries) {
        entries.forEach(function (entry) {
          if (!entry.isIntersecting) return;
          seen.unobserve(entry.target);
          entry.target.setAttribute('data-seen', '');
        });
        clearTimeout(seenTimer);
        seenTimer = setTimeout(report, 1000);
      }, { threshold: 0.6 })
    : null;

  function report() {
    var rows = document.querySelectorAll('.setu-rec[data-request-id]');
    Array.prototype.forEach.call(rows, function (row) {
      var ids = [];
      Array.prototype.forEach.call(row.querySelectorAll('[data-setu-rec-item][data-seen]'), function (card) {
        card.removeAttribute('data-seen');
        ids.push(card.getAttribute('data-product-id'));
      });
      if (!ids.length) return;
      publish('setu:rec_impression', {
        requestId: row.getAttribute('data-request-id'),
        placement: row.getAttribute('data-setu-rec'),
        section: row.getAttribute('data-list'),
        productIds: ids,
      });
    });
  }

  // --- Filling a row ----------------------------------------------------------
  function cards(root) {
    return Array.prototype.slice.call(root.querySelectorAll('[data-setu-rec-item]'));
  }

  // Which arrows make sense: none to go back at the start, none to go on at the end.
  function ends(row) {
    var track = row.querySelector('[data-track]');
    if (!track) return;
    row.toggleAttribute('data-at-start', track.scrollLeft < 8);
    row.toggleAttribute('data-at-end', track.scrollLeft + track.clientWidth > track.scrollWidth - 8);
  }

  function settle(row) {
    row.removeAttribute('data-loading');
    ends(row);
    var list = cards(row);
    // Nothing to show: the row hides, except in the theme editor where the merchant must still see the block.
    row.hidden = list.length === 0 && !(window.Shopify && window.Shopify.designMode);
    list.forEach(function (card) {
      var id = card.getAttribute('data-product-id');
      if (id && shown.indexOf(id) < 0) shown.push(id);
    });
  }

  function fill(row, html) {
    var box = document.createElement('div');
    box.innerHTML = html;
    var result = box.querySelector('[data-setu-rec-result]');
    var list = result ? cards(result) : [];
    if (!list.length) return settle(row); // keep the fallback, if there is one

    // What this row showed until now no longer counts; what other rows show is not repeated.
    cards(row).forEach(function (card) {
      var at = shown.indexOf(card.getAttribute('data-product-id'));
      if (at >= 0) shown.splice(at, 1);
    });
    list = list.filter(function (card) { return shown.indexOf(card.getAttribute('data-product-id')) < 0; });
    if (!list.length) return settle(row);

    var track = row.querySelector('[data-track]');
    track.textContent = '';
    list.forEach(function (card) {
      track.appendChild(card);
      if (seen) seen.observe(card);
    });
    track.scrollLeft = 0;
    row.setAttribute('data-request-id', result.getAttribute('data-request-id') || '');
    var heading = row.querySelector('[data-heading]');
    var title = result.getAttribute('data-title');
    if (heading && title && !row.hasAttribute('data-own-heading')) heading.textContent = title;
    settle(row);
  }

  function address(row) {
    var params = [];
    function add(key, value) {
      if (value !== null && value !== '') params.push(key + '=' + encodeURIComponent(value));
    }
    var vid = cookie('_setu_vid');
    add('render', 'cards');
    add('placement', row.getAttribute('data-setu-rec'));
    add('list', row.getAttribute('data-list')); // not "sections": Shopify answers that word itself
    add('limit', row.getAttribute('data-limit'));
    if (vid) {
      add('vid', vid);
      add('sid', cookie('_setu_sid'));
    }
    add('product', row.getAttribute('data-product'));
    add('collection_title', row.getAttribute('data-collection-title'));
    if (row.hasAttribute('data-cart')) params.push('cart=' + encodeURIComponent(row.getAttribute('data-cart')));
    add('exclude', shown.join(','));
    return (row.getAttribute('data-proxy') || '/apps/setu-seller') + '/recs?' + params.join('&');
  }

  function next() {
    if (busy) return;
    var row = queue.shift();
    if (!row) return;
    busy = true;
    var waiting = true;
    function release() { // the next row's turn
      if (!waiting) return;
      waiting = false;
      clearTimeout(timer);
      busy = false;
      next();
    }
    function arrive(html) { // in time or late: a late answer still fills the row
      try {
        if (html) fill(row, html);
        else settle(row);
      } catch (e) {
        settle(row);
      }
      release();
    }
    var timer = setTimeout(function () {
      settle(row);
      release();
    }, TIMEOUT_MS);
    try {
      fetch(address(row), { credentials: 'same-origin' })
        .then(function (response) { return response.ok ? response.text() : ''; })
        .then(arrive, function () { arrive(''); });
    } catch (e) {
      arrive('');
    }
  }

  function load(row) {
    if (row.__setuQueued) return;
    row.__setuQueued = true;
    queue.push(row);
    next();
  }

  var near = typeof IntersectionObserver === 'function'
    ? new IntersectionObserver(function (entries) {
        entries.forEach(function (entry) {
          if (!entry.isIntersecting) return;
          near.unobserve(entry.target);
          load(entry.target);
        });
      }, { rootMargin: '400px 0px' })
    : null;

  function scan() {
    Array.prototype.forEach.call(document.querySelectorAll('.setu-rec[data-setu-rec]'), function (row) {
      if (row.__setuWatched) return;
      row.__setuWatched = true;
      if (near) near.observe(row);
      else load(row);
    });
  }

  // --- Arrows -----------------------------------------------------------------
  document.addEventListener('click', function (event) {
    var button = event.target && event.target.closest ? event.target.closest('[data-setu-rec-step]') : null;
    if (!button) return;
    var row = button.closest('.setu-rec');
    var track = row && row.querySelector('[data-track]');
    if (!track) return;
    var distance = Number(button.getAttribute('data-setu-rec-step')) * track.clientWidth * 0.8;
    if (typeof track.scrollBy === 'function') track.scrollBy({ left: distance, behavior: 'smooth' });
    else track.scrollLeft += distance;
  });

  document.addEventListener('scroll', function (event) {
    var row = event.target && event.target.closest ? event.target.closest('.setu-rec') : null;
    if (row) ends(row);
  }, true);

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', scan);
  else scan();
  // The theme editor adds and re-renders blocks without reloading the page.
  document.addEventListener('shopify:section:load', scan);
})();
