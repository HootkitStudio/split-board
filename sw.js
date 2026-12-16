/*
 * Split-Board Service Worker
 *
 * このファイルは assets/notify.js の文字列定数 SW_SOURCE から生成したもの。
 * 直接編集せず、notify.js の SW_SOURCE を編集して再生成すること。
 * 公開時は SW_SOURCE の文字列をそのまま sw.js として切り出し、
 * index.html と並べて配信する。スコープはアプリのルート。
 *
 * - push: 端末鍵（IndexedDB）で復号して通知を表示する。復号できない場合は
 *   汎用文（「Split-Board」「通知があります」）で表示する
 * - 通知タップ: アプリを開き、URLフラグメントで該当画面へ寄せる
 * - キャッシュは最小限: ナビゲーションのみネットワーク優先、失敗時に
 *   キャッシュへフォールバックする（旧版が張り付かないようにする）
 */
"use strict";

var CACHE_NAME = "sb-shell-v1";
var IDB_NAME = "split-board-notify";
var IDB_STORE = "keys";
var IDB_KEY = "device-key";

function b64urlDecode(str) {
  var s = String(str).replace(/-/g, "+").replace(/_/g, "/");
  while (s.length % 4) s += "=";
  var bin = atob(s);
  var bytes = new Uint8Array(bin.length);
  for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

function idbGetKey() {
  return new Promise(function (resolve) {
    if (!self.indexedDB) {
      resolve(null);
      return;
    }
    var req = indexedDB.open(IDB_NAME, 1);
    req.onupgradeneeded = function () {
      req.result.createObjectStore(IDB_STORE);
    };
    req.onsuccess = function () {
      var db = req.result;
      var getReq = db
        .transaction(IDB_STORE, "readonly")
        .objectStore(IDB_STORE)
        .get(IDB_KEY);
      getReq.onsuccess = function () {
        db.close();
        resolve(getReq.result || null);
      };
      getReq.onerror = function () {
        db.close();
        resolve(null);
      };
    };
    req.onerror = function () {
      resolve(null);
    };
  });
}

function decryptPayload(payload) {
  return idbGetKey().then(function (key) {
    if (!key || !payload || !payload.iv || !payload.ct)
      throw new Error("no key or payload");
    return crypto.subtle
      .decrypt(
        { name: "AES-GCM", iv: b64urlDecode(payload.iv) },
        key,
        b64urlDecode(payload.ct),
      )
      .then(function (buf) {
        return JSON.parse(new TextDecoder().decode(buf));
      });
  });
}

function genericNotification() {
  return { title: "Split-Board", body: "通知があります", url: "", tag: "sb-notification" };
}

function resolveNotification(data) {
  var payload = null;
  if (data && typeof data === "object") {
    if (data.iv && data.ct) payload = data;
    else if (data.payload && data.payload.iv && data.payload.ct)
      payload = data.payload;
    else if (typeof data.title === "string") {
      // 平文で届いた場合のフォールバック
      return Promise.resolve({
        title: data.title,
        body: typeof data.body === "string" ? data.body : "",
        url: typeof data.url === "string" ? data.url : "",
        tag: typeof data.tag === "string" ? data.tag : "sb-notification",
      });
    }
  }
  if (!payload) return Promise.resolve(genericNotification());
  return decryptPayload(payload)
    .then(function (obj) {
      if (!obj || typeof obj.title !== "string")
        return genericNotification();
      return {
        title: obj.title,
        body: typeof obj.body === "string" ? obj.body : "",
        url: typeof obj.url === "string" ? obj.url : "",
        tag: typeof obj.tag === "string" ? obj.tag : "sb-notification",
      };
    })
    .catch(function () {
      return genericNotification();
    });
}

self.addEventListener("install", function (event) {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener("activate", function (event) {
  event.waitUntil(
    caches
      .keys()
      .then(function (names) {
        return Promise.all(
          names
            .filter(function (name) {
              return name !== CACHE_NAME;
            })
            .map(function (name) {
              return caches.delete(name);
            }),
        );
      })
      .then(function () {
        return self.clients.claim();
      }),
  );
});

self.addEventListener("push", function (event) {
  var data = null;
  try {
    data = event.data ? event.data.json() : null;
  } catch (e) {
    data = null;
  }
  event.waitUntil(
    resolveNotification(data).then(function (n) {
      var icon = new URL("icon-192.png", self.registration.scope).href;
      return self.registration.showNotification(n.title, {
        body: n.body,
        icon: icon,
        badge: icon,
        tag: n.tag,
        data: { url: n.url },
      });
    }),
  );
});

self.addEventListener("notificationclick", function (event) {
  event.notification.close();
  var hash =
    event.notification.data && typeof event.notification.data.url === "string"
      ? event.notification.data.url
      : "";
  var target = self.registration.scope + (hash.charAt(0) === "#" ? hash : "");
  event.waitUntil(
    self.clients
      .matchAll({ type: "window", includeUncontrolled: true })
      .then(function (clients) {
        for (var i = 0; i < clients.length; i++) {
          var client = clients[i];
          if (client.url.indexOf(self.registration.scope) === 0) {
            return client.focus().then(function (focused) {
              var c = focused || client;
              if (hash.charAt(0) === "#" && c.postMessage) {
                c.postMessage({ type: "sb-notify-nav", hash: hash });
              } else if (c.navigate) {
                return c.navigate(target);
              }
            });
          }
        }
        return self.clients.openWindow(target);
      }),
  );
});

self.addEventListener("pushsubscriptionchange", function (event) {
  // 購読が変わったら開いているアプリに再登録を促す。閉じている場合は
  // 次回起動時の自己修復で再登録される
  event.waitUntil(
    self.clients
      .matchAll({ type: "window", includeUncontrolled: true })
      .then(function (clients) {
        clients.forEach(function (client) {
          client.postMessage({ type: "sb-notify-resubscribe" });
        });
      }),
  );
});

self.addEventListener("fetch", function (event) {
  var request = event.request;
  if (request.method !== "GET" || request.mode !== "navigate") return;
  var url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  // index.html はネットワーク優先。オフライン時のみキャッシュを使う
  event.respondWith(
    fetch(request)
      .then(function (response) {
        if (response && response.ok) {
          var copy = response.clone();
          caches.open(CACHE_NAME).then(function (cache) {
            cache.put(self.registration.scope, copy);
          });
        }
        return response;
      })
      .catch(function () {
        return caches.match(self.registration.scope, { ignoreSearch: true });
      }),
  );
});

self.addEventListener("message", function (event) {
  if (event.data && event.data.type === "sb-skip-waiting") {
    self.skipWaiting();
  }
});
