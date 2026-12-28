/**
 * Setu Store recommendations – tracking script (app embed "Recommendation tracking").
 *
 * The web pixel runs in a sandbox and cannot see the page. This script can.
 * It listens to the theme's standard storefront events (shopify:search:update,
 * shopify:collection:update, shopify:product:select) and to clicks on product
 * cards, and hands them to the pixel with Shopify.analytics.publish().
 *
 * It never sends data anywhere itself. If the visitor has not consented, the
 * pixel is not loaded and these events go nowhere.
 *
 * When a visitor withdraws consent, it asks the app (through the app proxy) to
 * erase their profile and removes our cookies.
 */
(function () {
  'use strict';
  if (window.__setuDiscoveryBridge) return;
  window.__setuDiscoveryBridge = true;

  var script = document.querySelector('script[data-setu-tracking]');
  var pageType = (script && script.getAttribute('data-page-type')) || '';
  var proxy = (script && script.getAttribute('data-proxy')) || '/apps/setu-seller';
  var VISITOR_COOKIE = '_setu_vid';
  var SESSION_COOKIE = '_setu_sid';

  function consentAllows() {
    var privacy = window.Shopify && window.Shopify.customerPrivacy;
    if (!privacy || typeof privacy.analyticsProcessingAllowed !== 'function') return true; // Shopify still gates the pixel
    try {
      return privacy.analyticsProcessingAllowed();
    } catch (e) {
      return true;
    }
  }

  function publish(name, data) {
    if (!consentAllows()) return;
    var analytics = window.Shopify && window.Shopify.analytics;
    if (!analytics || typeof analytics.publish !== 'function') return;
    try {
      analytics.publish(name, data);
    } catch (e) {
      /* never break the page */
    }
  }

  /** The standard events put their data on the event itself; older builds used event.detail. */
  function field(event, key) {
    if (event && event[key] !== undefined) return event[key];
    return event && event.detail ? event.detail[key] : undefined;
  }

  /** Shopify's filter objects → a short list of { k, v } pairs. */
  function compactFilters(filters) {
    var out = [];
    (filters || []).forEach(function (f) {
      if (!f) return;
      if (f.productType) out.push({ k: 'type', v: f.productType });
      if (f.productVendor) out.push({ k: 'vendor', v: f.productVendor });
      if (f.tag) out.push({ k: 'tag', v: f.tag });
      if (f.available !== undefined) out.push({ k: 'available', v: String(f.available) });
      if (f.category && f.category.id) out.push({ k: 'category', v: f.category.id });
      if (f.price) out.push({ k: 'price', v: (f.price.min != null ? f.price.min : '') + '-' + (f.price.max != null ? f.price.max : '') });
      if (f.variantOption) out.push({ k: 'option:' + f.variantOption.name, v: f.variantOption.value || '' });
      if (f.taxonomyMetafield) out.push({ k: 'attribute:' + f.taxonomyMetafield.key, v: f.taxonomyMetafield.value || '' });
      if (f.productMetafield) out.push({ k: 'attribute:' + f.productMetafield.key, v: f.productMetafield.value || '' });
      if (f.variantMetafield) out.push({ k: 'attribute:' + f.variantMetafield.key, v: f.variantMetafield.value || '' });
    });
    return out.slice(0, 20);
  }

  /** Waits for the event's result (result count, chosen variant), but never longer than 4 seconds. */
  function settled(promise) {
    if (!promise || typeof promise.then !== 'function') return Promise.resolve(null);
    return Promise.race([
      promise.then(function (r) { return r || null; }, function () { return null; }),
      new Promise(function (resolve) { setTimeout(function () { resolve(null); }, 4000); }),
    ]);
  }

  // --- Search: predictive typing, filters and sorting on the results page ----
  var searchTimer = null;
  document.addEventListener('shopify:search:update', function (event) {
    var search = field(event, 'search') || {};
    var filters = compactFilters(search.productFilters);
    var onResultsPage = pageType === 'search';
    clearTimeout(searchTimer);
    // Predictive search fires on every keystroke: keep only where the typing stops.
    searchTimer = setTimeout(function () {
      settled(field(event, 'promise')).then(function (result) {
        publish('setu:search_update', {
          query: search.query || '',
          filters: filters,
          sortKey: search.sortKey || undefined,
          predictive: !onResultsPage,
          resultCount: result && typeof result.totalCount === 'number' ? result.totalCount : undefined,
        });
      });
    }, onResultsPage ? 0 : 900);
  });

  // --- Collection: filters and sorting -------------------------------------
  document.addEventListener('shopify:collection:update', function (event) {
    var collection = field(event, 'collection') || {};
    publish('setu:collection_update', {
      collectionId: collection.id || undefined,
      handle: collection.handle || undefined,
      filters: compactFilters(field(event, 'productFilters')),
      sortKey: field(event, 'sortKey') || undefined,
    });
  });

  // --- Variant chosen --------------------------------------------------------
  document.addEventListener('shopify:product:select', function (event) {
    var product = field(event, 'product') || {};
    var options = (field(event, 'selectedOptions') || []).slice(0, 6).map(function (o) {
      return { name: o.name, value: o.value };
    });
    settled(field(event, 'promise')).then(function (result) {
      publish('setu:variant_selected', {
        productId: product.id || undefined,
        handle: product.handle || undefined,
        options: options,
        variantId: result && result.variant ? result.variant.id : undefined,
      });
    });
  });

  // --- Clicks on product cards and on our own recommendation carousels -----
  function position(card) {
    var list = card.parentElement && card.parentElement.closest('[data-setu-rec], .product-grid, ul, slideshow-slides, [role="list"]');
    if (!list) return undefined;
    var cards = list.querySelectorAll('product-card, [data-setu-rec-item]');
    for (var i = 0; i < cards.length; i++) if (cards[i] === card) return i + 1;
    return undefined;
  }

  document.addEventListener(
    'click',
    function (event) {
      var target = event.target;
      if (!target || typeof target.closest !== 'function') return;
      var link = target.closest('a[href]');
      if (!link) return;

      var card = link.closest('product-card, [data-setu-rec-item]');
      if (card) {
        var productId = card.getAttribute('data-product-id');
        if (!productId) return;
        var rec = card.closest('[data-setu-rec]');
        if (rec) {
          publish('setu:rec_clicked', {
            productId: productId,
            placement: rec.getAttribute('data-setu-rec'),
            requestId: rec.getAttribute('data-request-id') || undefined,
            position: position(card),
          });
        } else {
          publish('setu:product_clicked', { productId: productId, list: pageType || 'page', position: position(card) });
        }
        return;
      }

      if (link.closest('header, [id*="header"], .menu-drawer')) {
        try {
          var url = new URL(link.href, location.origin);
          if (url.origin === location.origin) publish('setu:nav_clicked', { to: url.pathname.slice(0, 200) });
        } catch (e) {
          /* ignore odd links */
        }
      }
    },
    true
  );

  // --- Consent withdrawn: erase and forget -----------------------------------
  function cookie(name) {
    var match = document.cookie.match(new RegExp('(?:^|; )' + name + '=([^;]*)'));
    return match ? decodeURIComponent(match[1]) : null;
  }

  function forget() {
    var vid = cookie(VISITOR_COOKIE);
    document.cookie = VISITOR_COOKIE + '=; path=/; max-age=0';
    document.cookie = SESSION_COOKIE + '=; path=/; max-age=0';
    try {
      vid = vid || localStorage.getItem(VISITOR_COOKIE);
      localStorage.removeItem(VISITOR_COOKIE);
    } catch (e) {
      /* storage blocked */
    }
    if (!vid) return;
    try {
      fetch(proxy + '/visitor', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ vid: vid }),
        keepalive: true,
      }).catch(function () {});
    } catch (e) {
      /* never break the page */
    }
  }

  document.addEventListener('visitorConsentCollected', function (event) {
    var detail = (event && event.detail) || {};
    if (detail.analyticsAllowed === false || detail.preferencesAllowed === false) forget();
  });
})();
