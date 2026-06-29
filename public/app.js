const form = document.querySelector("#jobForm");
const jobDescription = document.querySelector("#jobDescription");
const resumePdf = document.querySelector("#resumePdf");
const provider = document.querySelector("#provider");
const model = document.querySelector("#model");
const baseUrl = document.querySelector("#baseUrl");
const apiKey = document.querySelector("#apiKey");
const progressBar = document.querySelector("#progressBar");
const taskStatus = document.querySelector("#taskStatus");
const taskMessage = document.querySelector("#taskMessage");
const downloads = document.querySelector("#downloads");
const historyList = document.querySelector("#historyList");
const refreshHistory = document.querySelector("#refreshHistory");
const generateMatch = document.querySelector("#generateMatch");
const generateIntro = document.querySelector("#generateIntro");
const saveApiKey = document.querySelector("#saveApiKey");
const importLatestCapture = document.querySelector("#importLatestCapture");
const captureStatus = document.querySelector("#captureStatus");
const saveDefaultResume = document.querySelector("#saveDefaultResume");
const defaultResumeStatus = document.querySelector("#defaultResumeStatus");

const providerDefaults = {
  deepseek: { baseUrl: "https://api.deepseek.com", model: "deepseek-chat" },
  kimi: { baseUrl: "https://api.moonshot.cn/v1", model: "moonshot-v1-8k" },
  glm: { baseUrl: "https://open.bigmodel.cn/api/paas/v4", model: "glm-4" },
  "openai-compatible": { baseUrl: "", model: "" },
  "local-demo": { baseUrl: "", model: "local-demo" },
};

const resultState = {
  match: null,
  intro: null,
};

loadConfig();
loadProviderKey();
loadHistory();
loadCaptureFromUrl();
loadDefaultResumeStatus();

provider.addEventListener("change", () => {
  const defaults = providerDefaults[provider.value] || providerDefaults.deepseek;
  baseUrl.value = defaults.baseUrl;
  model.value = defaults.model;
  loadProviderKey();
  persistConfig();
});

[provider, model, baseUrl].forEach((field) => {
  field.addEventListener("input", persistConfig);
});

saveApiKey.addEventListener("click", () => {
  saveProviderKey();
  setProgress(0, "密钥已保存", `已保存 ${provider.value} 的默认 API Key。`);
});

refreshHistory.addEventListener("click", loadHistory);

saveDefaultResume.addEventListener("click", async () => {
  if (!resumePdf.files?.length) {
    setDefaultResumeStatus("请先选择一个 PDF 简历文件。", "error");
    return;
  }
  const formData = new FormData();
  formData.append("resumePdf", resumePdf.files[0]);
  saveDefaultResume.disabled = true;
  setDefaultResumeStatus("正在保存默认简历...", "loading");
  try {
    const response = await fetch("/api/default-resume", {
      method: "POST",
      body: formData,
    });
    const payload = await parseResponse(response);
    if (!response.ok) throw new Error(payload.error || "默认简历保存失败");
    setDefaultResumeStatus(`已保存默认简历：${payload.filename || resumePdf.files[0].name}`, "success");
  } catch (error) {
    setDefaultResumeStatus(error.message, "error");
  } finally {
    saveDefaultResume.disabled = false;
  }
});

importLatestCapture.addEventListener("click", async () => {
  await importCapture("/api/browser-captures/latest");
});

generateMatch.addEventListener("click", async () => {
  downloads.innerHTML = "";
  resultState.match = null;
  renderOutputs();
  setProgress(4, "提交中", "正在创建匹配图任务。");
  setButtonsDisabled(true);

  try {
    const payload = await postForm("/api/jobs");
    persistConfig();
    pollJob(payload.jobId);
  } catch (error) {
    setProgress(100, "创建失败", error.message);
  } finally {
    setButtonsDisabled(false);
  }
});

generateIntro.addEventListener("click", async () => {
  resultState.intro = null;
  renderOutputs();
  setProgress(12, "生成中", "正在生成给招聘者的介绍语。");
  setButtonsDisabled(true);

  try {
    const introJob = await postForm("/api/intros");
    resultState.intro = introJob;
    renderOutputs();
    setProgress(100, "介绍语已生成", "可以复制后发给招聘者。");
    loadHistory();
  } catch (error) {
    setProgress(100, "介绍语失败", error.message);
    resultState.intro = { status: "failed", error: error.message };
    renderOutputs();
  } finally {
    setButtonsDisabled(false);
  }
});

downloads.addEventListener("click", async (event) => {
  const button = event.target.closest("[data-copy]");
  if (!button) return;
  const text = button.getAttribute("data-copy") || "";
  try {
    await navigator.clipboard.writeText(text);
    button.textContent = "已复制";
    setTimeout(() => {
      button.textContent = "复制";
    }, 1200);
  } catch {
    setProgress(100, "复制失败", "浏览器暂不允许自动复制，请手动选中文本复制。");
  }
});

historyList.addEventListener("click", async (event) => {
  const button = event.target.closest("[data-copy]");
  if (!button) return;
  const text = button.getAttribute("data-copy") || "";
  try {
    await navigator.clipboard.writeText(text);
    button.textContent = "已复制";
    setTimeout(() => {
      button.textContent = "复制";
    }, 1200);
  } catch {
    setProgress(100, "复制失败", "浏览器暂不允许自动复制，请手动选中文本复制。");
  }
});

form.addEventListener("submit", (event) => {
  event.preventDefault();
});

async function postForm(url) {
  const formData = new FormData(form);
  const response = await fetch(url, {
    method: "POST",
    body: formData,
  });
  const payload = await parseResponse(response);
  if (!response.ok) throw new Error(payload.error || payload.message || "任务失败");
  return payload;
}

async function parseResponse(response) {
  const text = await response.text();
  try {
    return JSON.parse(text);
  } catch {
    return {
      error: text || `请求失败：${response.status}`,
    };
  }
}

async function pollJob(jobId) {
  let keepGoing = true;
  while (keepGoing) {
    try {
      const response = await fetch(`/api/jobs/${jobId}`);
      const job = await parseResponse(response);
      if (!response.ok) throw new Error(job.error || "读取任务失败");

      if (job.status === "done") {
        resultState.match = job;
      } else if (job.status === "failed") {
        resultState.match = job;
      }
      renderJobStatus(job);
      renderOutputs();
      keepGoing = job.status === "queued" || job.status === "processing";
      if (keepGoing) await wait(1000);
    } catch (error) {
      setProgress(100, "读取失败", error.message);
      resultState.match = { status: "failed", error: error.message };
      renderOutputs();
      keepGoing = false;
    }
  }
  loadHistory();
}

function renderJobStatus(job) {
  const statusText = {
    queued: "排队中",
    processing: "生成中",
    done: "匹配图已生成",
    failed: "失败",
  }[job.status] || job.status;
  setProgress(job.progress || 0, statusText, job.message || "");
}

function renderOutputs() {
  const sections = [];
  if (resultState.match) sections.push(renderMatchResult(resultState.match));
  if (resultState.intro) sections.push(renderIntroResult(resultState.intro));
  downloads.innerHTML = sections.join("") || "";
}

function renderMatchResult(job) {
  if (job.status === "failed") {
    return `<div class="error-box">${escapeHtml(job.error || job.message || "匹配图生成失败")}</div>`;
  }
  const pdfUrl = job.files?.matchMap || job.files?.highlighted;
  return `
    <div class="output-card">
      <div class="output-head">
        <strong>匹配图结果</strong>
        <div class="downloads-inline">
          ${pdfUrl ? `<a href="${pdfUrl}">下载连线图 PDF</a>` : ""}
          ${job.files?.report ? `<a href="${job.files.report}">下载匹配报告</a>` : ""}
        </div>
      </div>
      ${renderMatchSummary(job.matchSummary)}
    </div>
  `;
}

function renderIntroResult(job) {
  if (job.status === "failed") {
    return `<div class="error-box">${escapeHtml(job.error || job.message || "介绍语生成失败")}</div>`;
  }
  const intro = job.recruiterIntro || "";
  return `
    <div class="output-card">
      <div class="output-head">
        <strong>给招聘者的介绍语</strong>
        ${intro ? `<button class="ghost-button compact" type="button" data-copy="${escapeAttr(intro)}">复制</button>` : ""}
      </div>
      <p class="intro-text">${escapeHtml(intro || "暂无介绍语")}</p>
    </div>
  `;
}

function renderMatchSummary(summary) {
  if (!summary) return "";
  const matched = summary.matched || [];
  const unmatched = summary.unmatched || [];
  return `
    <div class="match-summary">
      <h3>匹配概览</h3>
      <div class="summary-grid">
        <div>
          <h4>已匹配</h4>
          ${matched.length ? matched.map(renderSummaryItem).join("") : `<p class="muted-text">暂无明确匹配项</p>`}
        </div>
        <div>
          <h4>未匹配</h4>
          ${unmatched.length ? unmatched.map(renderSummaryItem).join("") : `<p class="muted-text">暂无未匹配项</p>`}
        </div>
      </div>
    </div>
  `;
}

function renderSummaryItem(item) {
  return `
    <article class="summary-item">
      <strong>${escapeHtml(item.title || item.id || "JD 内容")}</strong>
      <p>${escapeHtml(item.fullText || "")}</p>
      ${item.evidenceCount ? `<small>${item.evidenceCount} 条简历证据</small>` : ""}
    </article>
  `;
}

async function loadHistory() {
  try {
    const response = await fetch("/api/history");
    const history = await response.json();
    if (!response.ok) throw new Error(history.error || "读取历史失败");
    renderHistory(history);
  } catch (error) {
    historyList.innerHTML = `<div class="empty-state">${escapeHtml(error.message)}</div>`;
  }
}

function renderHistory(history) {
  if (!history.length) {
    historyList.innerHTML = `<div class="empty-state">暂无历史记录</div>`;
    return;
  }

  historyList.innerHTML = history
    .map((job) => {
      const taskType = job.taskType || "match";
      const created = new Date(job.createdAt).toLocaleString();
      const badge = job.status === "done" ? "done" : job.status === "failed" ? "failed" : "running";
      const title = taskType === "intro" ? "介绍语" : "匹配图";
      const summary = taskType === "intro"
        ? (job.recruiterIntro || job.message || "")
        : job.summary
          ? `强匹配 ${job.summary.strong || 0} / 弱匹配 ${job.summary.weak || 0}`
          : job.message || "";
      const links = renderHistoryLinks(job, taskType);
      return `
        <article class="history-item">
          <div>
            <div class="history-head">
              <span>${escapeHtml(created)} · ${escapeHtml(title)}</span>
              <span class="history-badge ${badge}">${escapeHtml(job.status)}</span>
            </div>
            <p>${escapeHtml(job.originalFilename || "简历 PDF")}</p>
            <small>${escapeHtml(summary).slice(0, 180)}</small>
          </div>
          ${links}
        </article>
      `;
    })
    .join("");
}

function renderHistoryLinks(job, taskType) {
  if (job.status !== "done") return "";
  if (taskType === "intro") {
    return job.recruiterIntro
      ? `<div class="history-links"><button class="ghost-button compact" type="button" data-copy="${escapeAttr(job.recruiterIntro)}">复制</button></div>`
      : "";
  }
  const pdfUrl = job.files?.matchMap || job.files?.highlighted;
  return `<div class="history-links">
    ${pdfUrl ? `<a href="${pdfUrl}">连线图</a>` : ""}
    ${job.files?.report ? `<a href="${job.files.report}">报告</a>` : ""}
  </div>`;
}

function setProgress(percent, status, message) {
  progressBar.style.width = `${Math.min(Math.max(percent, 0), 100)}%`;
  taskStatus.textContent = status;
  taskMessage.textContent = message;
}

function setButtonsDisabled(disabled) {
  generateMatch.disabled = disabled;
  generateIntro.disabled = disabled;
  importLatestCapture.disabled = disabled;
}

async function loadDefaultResumeStatus() {
  try {
    const response = await fetch("/api/default-resume");
    const payload = await parseResponse(response);
    if (!response.ok) throw new Error(payload.error || "读取默认简历状态失败");
    setDefaultResumeStatus(
      payload.configured ? `已设置默认简历：${payload.filename || "默认简历.pdf"}` : "未设置默认简历；可选择 PDF 后保存为默认。",
      payload.configured ? "success" : "",
    );
  } catch (error) {
    setDefaultResumeStatus(error.message, "error");
  }
}

function setDefaultResumeStatus(message, type = "") {
  defaultResumeStatus.textContent = message;
  defaultResumeStatus.className = `helper-text ${type}`.trim();
}

async function loadCaptureFromUrl() {
  const params = new URLSearchParams(window.location.search);
  const captureId = params.get("captureId");
  if (!captureId) return;
  await importCapture(`/api/browser-captures/${encodeURIComponent(captureId)}`);
}

async function importCapture(url) {
  setCaptureStatus("正在导入 Chrome 岗位内容...", "loading");
  importLatestCapture.disabled = true;
  try {
    const response = await fetch(url);
    const payload = await parseResponse(response);
    if (!response.ok) throw new Error(payload.error || "导入失败");
    jobDescription.value = payload.jobDescription || "";
    const title = payload.title ? `：${payload.title}` : "";
    setCaptureStatus(`已导入 Chrome 岗位内容${title}`, "success");
    setProgress(0, "岗位已导入", "可以继续上传简历，生成匹配图或介绍语。");
  } catch (error) {
    setCaptureStatus(error.message, "error");
  } finally {
    importLatestCapture.disabled = false;
  }
}

function setCaptureStatus(message, type = "") {
  captureStatus.textContent = message;
  captureStatus.className = `helper-text ${type}`.trim();
}

function persistConfig() {
  localStorage.setItem(
    "resumeMatcherConfig",
    JSON.stringify({
      provider: provider.value,
      model: model.value,
      baseUrl: baseUrl.value,
    }),
  );
}

function loadConfig() {
  const raw = localStorage.getItem("resumeMatcherConfig");
  if (!raw) return;
  try {
    const saved = JSON.parse(raw);
    if (saved.provider) provider.value = saved.provider;
    if (saved.model !== undefined) model.value = saved.model;
    if (saved.baseUrl !== undefined) baseUrl.value = saved.baseUrl;
  } catch {
    localStorage.removeItem("resumeMatcherConfig");
  }
}

function saveProviderKey() {
  const keys = JSON.parse(localStorage.getItem("resumeMatcherApiKeys") || "{}");
  keys[provider.value] = apiKey.value;
  localStorage.setItem("resumeMatcherApiKeys", JSON.stringify(keys));
}

function loadProviderKey() {
  try {
    const keys = JSON.parse(localStorage.getItem("resumeMatcherApiKeys") || "{}");
    apiKey.value = keys[provider.value] || "";
  } catch {
    localStorage.removeItem("resumeMatcherApiKeys");
    apiKey.value = "";
  }
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function escapeAttr(value) {
  return escapeHtml(value).replace(/'/g, "&#39;");
}
