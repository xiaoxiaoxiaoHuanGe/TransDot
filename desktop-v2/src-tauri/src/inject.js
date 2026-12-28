import { ImageJob } from '../../client/imageJob'
/* One receiver shared by the packaged history and quick-send views. WebView2
   retains the HttpOnly credentials. Never pass them to the native bridge. */
(() => {
  if (window.top !== window ||
      window.location.origin !== window.__TRANSDOT_TRUSTED_ORIGIN__) return;
  if (window.__transdotDesktopReceiver) return;
  let notify = () => {};
  let socket = null;
  let closed = true;
  let timer = null;
  let ownDeviceId = "";
  let lifetime = new AbortController();
  let counter = 0;
  // Both the packaged panel and the background receiver share this document.
  let tail = Promise.resolve();
  let manual = 0;
  let pendingImage;
  function cancelImage() {
    pendingImage?.controller.abort();
    pendingImage = undefined;
  }
  function enqueue(write) {
    const result = tail.then(write);
    tail = result.catch(() => {});
    return result;
  }
  function manualWrite(write) {
    cancelImage();
    ++counter;
    ++manual;
    return enqueue(write).finally(() => { --manual; });
  }
  function automatic(id, name, args, job) {
    return enqueue(async () => {
      if (manual || id !== counter || closed) return false;
      if (job) return job.wait(job.native(() => invoke(name, args),
        () => !manual && id === counter && !closed));
      await invoke(name, args);
      return true;
    });
  }
  let pollTimer = null;
  let polling = false;
  let latestInitialized = false;
  let snapshotEpoch = 0;
  let ticks = 0;
  let lastPage;
  // Keep the same anti-entropy interval even when connected, but avoid
  // rebuilding React rows when the server returns exactly the same values.
  function sameRecord(a, b) {
    if (a === b) return true;
    if (!a || !b) return false;
    const keys = Object.keys(a);
    return keys.length === Object.keys(b).length &&
      keys.every(key => key === "file" ? sameRecord(a.file,b.file) : a[key] === b[key]);
  }
  function remember(id) {
    if (seen.size > 1024) {
      for (const old of seen) { seen.delete(old); if (seen.size <= 512) break; }
    }
    seen.add(id);
  }
  let connected = false;
  let queuedRefresh = false;
  const seen = new Set();
  const invoke = (name, args) => {
    const fn = window.__TAURI__?.core?.invoke || window.__TAURI_INTERNALS__?.invoke;
    if (typeof fn !== "function") throw new Error("Tauri IPC unavailable");
    return fn(name, args);
  };
  // An actual end-to-end IPC test that does NOT need an Android message.
  // This validates remote page JS -> Tauri command -> Windows clipboard.
  window.__transdotDesktopTest = async () => {
    try {
      await invoke('copy_text', {text:'TransDot 桌面消息接收链路测试成功'});
      await updateStatus('桌面网页到 Windows 剪贴板的调用链路测试成功');
    } catch (error) {
      await updateStatus('桌面消息链路测试失败：' + String(error).slice(0,120));
    }
  };
  async function updateStatus(status) {
    try { await invoke('receiver_diagnostic', {status}); }
    catch (error) { console.warn('[TransDot v2] diagnostic unavailable:', error); }
  }
  function retry() {
    if (closed || timer) return;
    timer = setTimeout(() => { timer = null; connect(); }, 2300);
  }
  // A new pairing in the same WebView must not inherit the old clipboard queue.
  function resetReceiver() {
    cancelImage();
    lifetime.abort();
    lifetime = new AbortController();
    counter++;
    ownDeviceId = "";
    seen.clear();
    lastPage = undefined;
    latestInitialized = false;
    queuedRefresh = false;
    connected = false;
    ticks = 0;
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = null;
    polling = false;
    socket?.close();
    socket = null;
  }
  function invalidate() {
    resetReceiver();
    notify("invalid");
    retry();
  }
  function safeImagePath(value) {
    try {
      const url = new URL(value, location.origin);
      if (url.origin !== location.origin || url.search || url.hash ||
          !/^\/api\/v1\/files\/[^/]+\/download$/.test(url.pathname)) return null;
      return url.pathname;
    } catch { return null; }
  }
  async function asPngBytes(blob) {
    // Rust checks format and dimensions before decoding. Existing PNGs can
    // cross the binary IPC bridge without canvas or a second encoding.
    if (blob.type === "image/png") return new Uint8Array(await blob.arrayBuffer());
    const bitmap = await createImageBitmap(blob);
    try {
      if (!bitmap.width || !bitmap.height || bitmap.width * bitmap.height > 12_000_000) return null;
      const canvas = document.createElement("canvas");
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
      canvas.getContext("2d").drawImage(bitmap, 0, 0);
      const png = await new Promise(resolve => canvas.toBlob(resolve,"image/png"));
      canvas.width = canvas.height = 0;
      return png && png.size <= 12*1024*1024 ? new Uint8Array(await png.arrayBuffer()) : null;
    } finally {
      bitmap.close();
    }
  }
  async function onCreated(message) {
    if (!message || message.shared_history || typeof message.id !== "string" || !["text", "image"].includes(message.type) ||
        message.source_device_id === ownDeviceId || seen.has(message.id)) return;
    // Servers predating temporary access omit this field. Never let a
    // temporary sender overwrite or cancel a pending trusted clipboard write.
    if (message.source_authorization_mode !== undefined &&
        message.source_authorization_mode !== "trusted") return;
    remember(message.id);
    if (manual) return;
    cancelImage();
    const requestId = ++counter;
    if (message.type === "image") pendingImage = {id: message.id, controller: new AbortController()};
    const controller = pendingImage?.controller;
    const signal = controller?.signal || lifetime.signal;
    const job = controller && new ImageJob('自动', () => controller.abort());
    void updateStatus('收到新' + (message.type === 'text' ? '文字' : '图片') + '，准备写入');
    try {
      if (job) job.stage = '权限检查';
      const enabled = invoke("clipboard_enabled");
      if (!await (job ? job.wait(enabled) : enabled)) {
        void updateStatus('收到消息，但自动复制已暂停或来源校验失败');
        return;
      }
      if (requestId !== counter) return;
      if (message.type === "text" && typeof message.text_content === "string") {
        if (!await automatic(requestId, "copy_text", {text: message.text_content})) return;
        void updateStatus('最新文字已写入 Windows 剪贴板');
      } else if (job && message.file?.status === "available" &&
                 message.file?.size_bytes <= 12*1024*1024) {
        const path = safeImagePath(message.file.download_url);
        if (!path) return;
        job.stage = '下载';
        const response = await job.wait(fetch(path, {credentials:"same-origin",cache:"no-store",signal}));
        if (!response.ok) throw Error();
        const blob = await job.wait(response.blob());
        if (signal.aborted) return;
        job.stage = '转换';
        if (blob.size > 12*1024*1024 || !blob.type.startsWith("image/")) throw Error();
        const data = await job.wait(asPngBytes(blob));
        if (signal.aborted || requestId !== counter) return;
        if (!data) throw Error();
        job.stage = '排队';
        if (!await job.wait(automatic(requestId, "copy_image_png", data, job))) return;
        void updateStatus('最新图片已写入 Windows 剪贴板');
      }
    } catch {
      if (requestId !== counter || closed) return;
      if (job && !job.expired && job.stage !== '系统写入') job.record('失败');
      notify("copyError", message.id);
      void updateStatus(job ? '自动复制图片' + job.stage + (job.expired ? '超时' : '失败') : '自动复制文字失败');
    } finally {
      job?.close();
      if (pendingImage?.controller.signal === signal) pendingImage = undefined;
    }
  }
  // REST is the durable source of truth. WebSocket wakes us immediately,
  // while this fallback handles dropped events or a disconnected socket.
  // The first successful fetch only seeds IDs: no historical clipboard writes.
  async function pollNewMessages() {
    if (closed || !ownDeviceId) return;
    if (polling) { queuedRefresh = true; return; }
    const epoch = snapshotEpoch;
    const {signal} = lifetime;
    polling = true;
    try {
      const response = await fetch('/api/v1/messages?limit=50', {
        credentials: 'same-origin', cache: 'no-store', signal
      });
      if (signal.aborted || epoch !== snapshotEpoch) return;
      if (response.status === 401) { invalidate(); return; }
      if (!response.ok) throw new Error('消息校验 HTTP ' + response.status);
      const page = await response.json();
      if (signal.aborted || epoch !== snapshotEpoch) return;
      if (!Array.isArray(page.messages)) throw new Error('消息列表格式无效');
      if (lastPage && lastPage.next_before === page.next_before &&
          lastPage.messages.length === page.messages.length &&
          page.messages.every((row,i) => sameRecord(row, lastPage.messages[i]))) return;
      lastPage = page;
      notify("snapshot", page);
      const sorted = page.messages.slice().sort((a,b) =>
        Date.parse(a.created_at || '') - Date.parse(b.created_at || ''));
      if (!latestInitialized) {
        for (const m of sorted) if (typeof m.id === 'string') remember(m.id);
        latestInitialized = true;
        await updateStatus('接收器已就绪：实时监听及消息校验均已启用');
      } else {
        for (const message of sorted) void onCreated(message);
      }
    } catch (error) {
      if (signal.aborted) return;
      lastPage = undefined;
      notify("syncError");
      await updateStatus('消息校验失败：' + String(error).slice(0,120));
    } finally {
      if (!signal.aborted) {
        polling = false;
        if (queuedRefresh) { queuedRefresh = false; void pollNewMessages(); }
      }
    }
  }
  async function connect(initialDeviceId) {
    if (closed || socket || location.origin !== window.__TRANSDOT_TRUSTED_ORIGIN__) return;
    if (!window.__TAURI__?.core?.invoke && !window.__TAURI_INTERNALS__?.invoke) {
      console.warn('[TransDot v2] Native clipboard bridge unavailable on remote origin');
      if (document.body && !document.getElementById('__transdot_native_notice')) {
        const notice = document.createElement('aside');
        notice.id = '__transdot_native_notice';
        notice.textContent = 'TransDot 桌面剪贴板组件未连接；请使用新版安装包或查看系统托盘诊断。';
        notice.style.cssText = 'position:fixed;bottom:12px;right:12px;z-index:2147483647;padding:10px 14px;border:1px solid #e3bb76;border-radius:8px;background:#fff7e6;color:#8a5000;font:13px system-ui;max-width:360px';
        document.body.appendChild(notice);
      }
      retry();
      return;
    }
    let {signal} = lifetime;
    try {
      if (!initialDeviceId) {
        const result = await fetch("/api/v1/auth/session",
          {credentials:"same-origin",cache:"no-store",signal});
        if (signal.aborted) return;
        if (!result.ok) {
          if (result.status === 401) { invalidate(); return; }
          retry(); return;
        }
        const session = await result.json();
        if (signal.aborted) return;
        if (!session.authenticated || !session.device_id) { invalidate(); return; }
        if (ownDeviceId && ownDeviceId !== session.device_id) {
          resetReceiver();
          signal = lifetime.signal;
          notify("identity", session);
        }
        initialDeviceId = session.device_id;
      }
      ownDeviceId = initialDeviceId;
      await updateStatus('已授权电脑，正在连接实时消息');
      if (signal.aborted) return;
      if (!pollTimer) {
        await pollNewMessages();
        if (signal.aborted) return;
        pollTimer = setInterval(() => {
          // Use the socket in normal operation. Check REST more frequently
          // during a disconnect so clipboard delivery can still recover.
          if (!connected || ++ticks >= 5) { ticks = 0; void pollNewMessages(); }
        }, 4000);
      }
      const url = new URL("/ws", location.href);
      url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
      socket = new WebSocket(url.toString());
      socket.onopen = () => {
        if (signal.aborted) return;
        connected = true;
        notify("connection", true);
        void pollNewMessages();
        void updateStatus('WebSocket 已连接，等待新消息');
      };
      socket.onmessage = event => {
        if (signal.aborted) return;
        try {
          const packet = JSON.parse(event.data);
          if (pendingImage && (packet.type === "file.expired" || packet.type === "message.deleted")
              && packet.data?.message_id === pendingImage.id) {
            ++counter;
            cancelImage();
          }
          if (packet.type === "message.created") void onCreated(packet.data);
          if (packet.type === "message.shared" && packet.data?.id) remember(packet.data.id);
          if (packet.type === "device.replaced" ||
              (["device.revoked", "device.expired"].includes(packet.type) && packet.data?.id === ownDeviceId)) {
            invalidate();
            return;
          }
          const changed = ["message.created", "message.shared", "message.updated", "message.deleted", "file.expired", "device.updated"].includes(packet.type);
          if (changed) lastPage = undefined;
          if (polling && changed) {
            // Do not let an older in-flight REST snapshot undo this live event.
            snapshotEpoch++;
            queuedRefresh = true;
          }
          if (packet.type === "history.changed" && packet.data?.device_id === ownDeviceId) {
            snapshotEpoch++;
            counter++;
            cancelImage();
            latestInitialized = false;
            lastPage = undefined;
            void pollNewMessages();
          }
          notify(packet.type, packet.data);
        } catch (error) {console.warn("[TransDot v2] Bad WebSocket event",error);}
      };
      socket.onclose = () => {
        if (signal.aborted) return;
        socket = null;
        connected = false;
        notify("connection", false);
        void updateStatus('实时消息已断开，尝试重连');
        retry();
      };
      socket.onerror = () => {};
    } catch (error) {
      if (signal.aborted) return;
      notify("connection", false);
      console.warn("[TransDot v2] Waiting for session:",error);
      retry();
    }
  }
  function stop() {
    closed = true;
    if (timer) clearTimeout(timer);
    timer = null;
    notify = () => {};
    resetReceiver();
  }
  function refresh() {
    if (closed) return;
    if (!socket && timer) {
      clearTimeout(timer);
      timer = null;
      void connect();
    } else void pollNewMessages();
  }
  window.__transdotDesktopReceiver = {
    manualWrite,
    start(deviceId, listener) {
      stop();
      closed = false;
      notify = listener;
      void connect(deviceId);
    },
    stop,
    refresh,
  };
  window.addEventListener("online", refresh);
  window.addEventListener("pagehide", stop, {once:true});
})();
