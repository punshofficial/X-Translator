(function installXDataBridge(global) {
  "use strict";

  const VERSION = 1;
  const EVENT_NAME = "x-translator:tweet-data";
  const MAX_RECORDS = 400;
  const MAX_TEXT_LENGTH = 100000;
  const MAX_ENTITIES = 500;
  const ID_PATTERN = /^\d{1,30}$/;
  const GRAPHQL_PATH = /^\/(?:i\/api\/)?graphql\/[^/]+\/([^/?#]+)/u;
  const X_API_PATH = /^\/(?:i\/api\/|graphql\/|1\.1\/|2\/)/u;
  const xhrRequests = new WeakMap();

  function decodeHtmlEntities(value) {
    return String(value || "").replace(
      /&(?:amp|lt|gt|quot|#39|apos);/g,
      (entity) => ({
        "&amp;": "&",
        "&lt;": "<",
        "&gt;": ">",
        "&quot;": '"',
        "&#39;": "'",
        "&apos;": "'",
      })[entity] || entity,
    );
  }

  function safeId(value) {
    const id = typeof value === "string" || typeof value === "number"
      ? String(value)
      : "";
    return ID_PATTERN.test(id) ? id : "";
  }

  function safeIndices(value) {
    if (!Array.isArray(value) || value.length !== 2) return null;
    const start = Number(value[0]);
    const end = Number(value[1]);
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start) {
      return null;
    }
    return [start, end];
  }

  function safeUrl(value) {
    if (typeof value !== "string" || value.length > 4096 || !/^https:\/\//i.test(value)) {
      return "";
    }
    try {
      const url = new URL(value);
      return url.protocol === "https:" && !url.username && !url.password ? value : "";
    } catch {
      return "";
    }
  }

  function locateToken(text, token) {
    const start = text.indexOf(token);
    return start < 0 ? null : [start, start + token.length];
  }

  function normalizeEntity(type, entity, text, points) {
    if (!entity || typeof entity !== "object") return null;
    let indices = safeIndices(entity.indices || [entity.start, entity.end]);

    if (type === "url" || type === "media") {
      let raw = typeof entity.url === "string" ? entity.url.slice(0, 2048) : "";
      if (!raw && type === "media" && indices) {
        const token = (points || text).slice(...indices);
        raw = Array.isArray(token) ? token.join("") : token;
        if (!/^https:\/\/t\.co\/\w+$/u.test(raw)) return null;
      }
      if (!raw) return null;
      indices ||= locateToken(text, raw);
      if (!indices) return null;
      return {
        type,
        indices,
        raw,
        display: decodeHtmlEntities(entity.display_url || raw).slice(0, 2048),
        href: safeUrl(entity.expanded_url || entity.media_url_https || raw),
      };
    }

    const prefix = type === "mention" ? "@" : type === "hashtag" ? "#" : "$";
    const name = String((type === "mention" ? entity.screen_name : entity.text || entity.tag) || "")
      .replace(/^[@#$]/, "")
      .slice(0, 256);
    if (!name) return null;
    indices ||= locateToken(text, prefix + name);
    if (!indices) return null;
    return {
      type,
      indices,
      raw: `${prefix}${name}`,
      display: `${prefix}${name}`,
      href: type === "mention"
        ? `https://x.com/${encodeURIComponent(name)}`
        : `https://x.com/search?q=${encodeURIComponent(`${prefix}${name}`)}`,
    };
  }

  function normalizeEntities(entitySet, text, points) {
    if (!entitySet || typeof entitySet !== "object") return [];
    const groups = [
      ["url", entitySet.urls],
      ["media", entitySet.media],
      ["mention", entitySet.user_mentions],
      ["hashtag", entitySet.hashtags],
      ["cashtag", entitySet.symbols],
    ];
    const entities = [];
    for (const [type, values] of groups) {
      if (!Array.isArray(values)) continue;
      for (const value of values.slice(0, MAX_ENTITIES)) {
        const normalized = normalizeEntity(type, value, text, points);
        if (normalized) entities.push(normalized);
        if (entities.length >= MAX_ENTITIES) break;
      }
      if (entities.length >= MAX_ENTITIES) break;
    }
    entities.sort((a, b) => a.indices[0] - b.indices[0] || a.indices[1] - b.indices[1]);
    return entities;
  }

  function unwrapTweet(value) {
    if (!value || typeof value !== "object") return null;
    if (value.__typename === "TweetWithVisibilityResults" && value.tweet) return value.tweet;
    return value;
  }

  function quotedTweetId(tweet) {
    const quoted = tweet.quoted_tweet_results;
    return safeId(unwrapTweet(quoted?.result || quoted)?.rest_id)
      || safeId(unwrapTweet(tweet.quoted_status_result?.result)?.rest_id)
      || safeId(tweet.legacy?.quoted_status_id_str);
  }

  function recordFromTweet(input) {
    const tweet = unwrapTweet(input);
    if (!tweet || typeof tweet !== "object") return null;
    const id = safeId(tweet.rest_id);
    if (!id) return null;

    const note = tweet.note_tweet?.note_tweet_results?.result;
    const legacy = tweet.legacy && typeof tweet.legacy === "object" ? tweet.legacy : null;
    const noteText = typeof note?.text === "string" ? note.text : "";
    const details = tweet.details;
    const detailsText = typeof details?.full_text === "string" ? details.full_text : "";
    const rawText = noteText || detailsText
      || (typeof legacy?.full_text === "string" && legacy.full_text)
      || (typeof tweet.full_text === "string" && tweet.full_text);
    if (!rawText || rawText.length > MAX_TEXT_LENGTH) return null;

    const source = noteText ? "note" : detailsText ? "details" : "legacy";
    const text = decodeHtmlEntities(rawText);
    const entities = legacy?.entities || tweet.entities || {};
    const entitySet = noteText ? note.entity_set || note.entities : {
      urls: tweet.url_entities || details?.url_entities || entities.urls,
      media: tweet.media_entities2 || details?.media_entities2 || legacy?.extended_entities?.media || entities.media,
      hashtags: tweet.hashtag_entities || details?.hashtag_entities || entities.hashtags,
      user_mentions: tweet.user_mention_entities || entities.user_mentions,
      symbols: tweet.cashtag_entities || entities.symbols,
    };
    let displayRange = noteText ? null : safeIndices(
      details?.display_text_range || legacy?.display_text_range || tweet.display_text_range,
    );
    // Relay counts Unicode code points. The content script slices UTF-16 strings.
    const points = source === "details" && /[\u{10000}-\u{10ffff}]/u.test(rawText)
      ? Array.from(rawText) : null;
    if (displayRange && source === "details" && (points || text !== rawText)) {
      displayRange = displayRange.map((end) => (
        decodeHtmlEntities(points ? points.slice(0, end).join("") : rawText.slice(0, end)).length
      ));
    }

    return {
      id,
      text,
      lang: String(details?.lang || legacy?.lang || tweet.lang || note?.lang || "").slice(0, 32),
      textSource: source,
      displayRange,
      entities: normalizeEntities(entitySet, rawText, points),
      quotedId: quotedTweetId(tweet),
    };
  }

  function isTweetCandidate(value) {
    if (!value || typeof value !== "object") return false;
    if (value.__typename === "Tweet" || value.__typename === "TweetWithVisibilityResults") {
      return true;
    }
    return Boolean(value.rest_id && (
      value.details?.full_text
      || value.legacy?.full_text
      || value.full_text
      || value.note_tweet?.note_tweet_results?.result?.text
    ));
  }

  function preferRecord(current, candidate) {
    if (!current) return candidate;
    const preferCandidate = (candidate.textSource === "note") !== (current.textSource === "note")
      ? candidate.textSource === "note"
      : candidate.text.length > current.text.length;
    const [best, other] = preferCandidate ? [candidate, current] : [current, candidate];
    const quotedId = best.quotedId || other.quotedId;
    const lang = best.lang || other.lang;
    const entities = best.text === other.text && !best.entities.length && other.entities.length
      ? other.entities : best.entities;
    if (best.quotedId === quotedId && best.lang === lang && best.entities === entities) return best;
    return { ...best, quotedId, lang, entities };
  }

  function collectTweetRecords(payload) {
    if (!payload || typeof payload !== "object") return [];
    const records = new Map();
    const seen = new Set();
    const stack = [payload];
    let visited = 0;

    while (stack.length && records.size < MAX_RECORDS && visited < 100000) {
      const value = stack.pop();
      if (!value || typeof value !== "object" || seen.has(value)) continue;
      seen.add(value);
      visited += 1;

      if (isTweetCandidate(value)) {
        const record = recordFromTweet(value);
        if (record) records.set(record.id, preferRecord(records.get(record.id), record));
      }

      if (Array.isArray(value)) {
        for (let index = value.length - 1; index >= 0; index -= 1) stack.push(value[index]);
      } else {
        for (const child of Object.values(value)) stack.push(child);
      }
    }

    return Array.from(records.values());
  }

  function requestDescriptor(value) {
    let url = "";
    if (typeof value === "string") url = value;
    else if (value instanceof URL) url = value.href;
    else if (value && typeof value.url === "string") url = value.url;
    if (!url) return null;

    let parsed;
    try {
      parsed = new URL(url, global.location?.href || "https://x.com/");
    } catch {
      return null;
    }

    const hostname = parsed.hostname.toLowerCase();
    const isXHost = hostname === "x.com"
      || hostname.endsWith(".x.com")
      || hostname === "twitter.com"
      || hostname.endsWith(".twitter.com");
    if (!isXHost || !X_API_PATH.test(parsed.pathname)) return null;
    if (parsed.pathname.startsWith("/graphql/") && hostname !== "api.x.com") return null;

    const graphqlMatch = parsed.pathname.match(GRAPHQL_PATH);
    if (graphqlMatch) {
      try {
        return { url: parsed.href, operation: decodeURIComponent(graphqlMatch[1]) };
      } catch {
        return { url: parsed.href, operation: graphqlMatch[1] };
      }
    }

    const name = parsed.pathname
      .split("/")
      .filter(Boolean)
      .at(-1)
      ?.replace(/\.json$/u, "") || "api";
    return { url: parsed.href, operation: `api_${name}` };
  }

  function publish(operation, records) {
    if (!records.length) return;
    document.dispatchEvent(new CustomEvent(EVENT_NAME, {
      detail: JSON.stringify({
        version: VERSION,
        operation: String(operation || "unknown")
          .replace(/[^A-Za-z0-9_]/g, "")
          .slice(0, 100),
        records: records.slice(0, MAX_RECORDS),
      }),
    }));
  }

  function inspectPayload(payload, operation) {
    publish(operation, collectTweetRecords(payload));
  }

  async function inspectFetchResponse(response, operation) {
    if (!response || !response.ok || response.type === "opaque") return;
    const contentType = response.headers?.get?.("content-type") || "";
    if (contentType && !/json/i.test(contentType)) return;
    const payload = await response.clone().json();
    inspectPayload(payload, operation);
  }

  function inspectXhrResponse(request, operation) {
    if (!request || request.status < 200 || request.status >= 300) return;
    const contentType = request.getResponseHeader?.("content-type") || "";
    if (contentType && !/json/i.test(contentType)) return;

    let payload;
    if (request.responseType === "json") {
      payload = request.response;
    } else if (!request.responseType || request.responseType === "text") {
      const text = typeof request.responseText === "string"
        ? request.responseText
        : request.response;
      if (typeof text !== "string" || !text) return;
      payload = JSON.parse(text);
    } else {
      return;
    }
    inspectPayload(payload, operation);
  }

  // At document_start the page has not populated its hydration data yet.
  // Read only the two known roots. Never evaluate script contents or issue a request.
  function observeInitialData() {
    const sent = new Map();
    function inspect() {
      const records = new Map();
      for (const read of [() => global.__INITIAL_DATA__, () => global.$R?.tsr]) {
        try {
          let data = read();
          if (typeof data === "string" && data.length <= 20_000_000) data = JSON.parse(data);
          for (const record of collectTweetRecords(data)) {
            const previous = records.get(record.id) || sent.get(record.id);
            const best = preferRecord(previous, record);
            if (previous !== best) records.set(record.id, best);
          }
        } catch {
          // A malformed or unavailable root must not disable the other source.
        }
      }
      const changes = [...records.values()].slice(0, MAX_RECORDS);
      for (const record of changes) sent.set(record.id, record);
      publish("InitialData", changes);
    }
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", inspect, { once: true });
    } else {
      global.setTimeout?.(inspect, 0);
    }
    if (document.readyState !== "complete") global.addEventListener?.("load", inspect, { once: true });
  }

  function observeFetch() {
    if (typeof global.fetch !== "function") return;
    const originalFetch = global.fetch;
    global.fetch = new Proxy(originalFetch, {
      apply(target, thisArg, argumentsList) {
        const descriptor = requestDescriptor(argumentsList[0]);
        const result = Reflect.apply(target, thisArg, argumentsList);
        if (descriptor) {
          Promise.resolve(result)
            .then((response) => inspectFetchResponse(response, descriptor.operation))
            .catch(() => {});
        }
        return result;
      },
    });
  }

  function observeXhr() {
    const Xhr = global.XMLHttpRequest;
    const prototype = Xhr?.prototype;
    if (
      typeof Xhr !== "function"
      || typeof prototype?.open !== "function"
      || typeof prototype?.send !== "function"
    ) return;

    const originalOpen = prototype.open;
    const originalSend = prototype.send;

    prototype.open = new Proxy(originalOpen, {
      apply(target, thisArg, argumentsList) {
        const result = Reflect.apply(target, thisArg, argumentsList);
        xhrRequests.set(thisArg, requestDescriptor(argumentsList[1]));
        return result;
      },
    });

    prototype.send = new Proxy(originalSend, {
      apply(target, thisArg, argumentsList) {
        const descriptor = xhrRequests.get(thisArg);
        if (!descriptor || typeof thisArg.addEventListener !== "function") {
          return Reflect.apply(target, thisArg, argumentsList);
        }

        const onLoad = () => {
          try {
            inspectXhrResponse(thisArg, descriptor.operation);
          } catch {
            // Never let response inspection affect X itself.
          }
        };
        const cleanup = () => {
          thisArg.removeEventListener?.("load", onLoad);
          thisArg.removeEventListener?.("loadend", cleanup);
        };
        thisArg.addEventListener("load", onLoad);
        thisArg.addEventListener("loadend", cleanup);

        try {
          return Reflect.apply(target, thisArg, argumentsList);
        } catch (error) {
          cleanup();
          throw error;
        }
      },
    });
  }

  global.XTranslatorPageBridge = Object.freeze({
    VERSION,
    EVENT_NAME,
    collectTweetRecords,
  });

  if (typeof document === "undefined" || typeof document.dispatchEvent !== "function") return;
  observeFetch();
  observeXhr();
  observeInitialData();
})(globalThis);
