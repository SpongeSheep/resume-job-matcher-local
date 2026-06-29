chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type !== "boss-capture") return false;

  fetch("http://127.0.0.1:5177/api/browser-captures", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(message.payload),
  })
    .then(async (response) => {
      const text = await response.text();
      let payload;
      try {
        payload = JSON.parse(text);
      } catch {
        payload = { error: text || `请求失败：${response.status}` };
      }
      if (!response.ok) {
        throw new Error(payload.error || "导入失败");
      }
      const targetUrl = `http://127.0.0.1:5177/?captureId=${encodeURIComponent(payload.id)}`;
      chrome.tabs.create({ url: targetUrl });
      sendResponse({ ok: true, captureId: payload.id });
    })
    .catch((error) => {
      sendResponse({
        ok: false,
        error: error.message || "请先启动本地网页服务。",
      });
    });

  return true;
});
